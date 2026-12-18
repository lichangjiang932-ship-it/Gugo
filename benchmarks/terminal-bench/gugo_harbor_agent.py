"""Gugo adapters for Terminal-Bench 2.0 (Harbor) and Terminal-Bench 1.x (TmuxSession).

Usage with Harbor / Terminal-Bench 2.0:
    PYTHONPATH=benchmarks/terminal-bench harbor run \
        --dataset terminal-bench@2.0 \
        --agent-import-path gugo_harbor_agent:GugoHarborAgent \
        --model magpie:auto/gpt-6.1-sol

Usage with Terminal-Bench 1.x:
    PYTHONPATH=benchmarks/terminal-bench tb run \
        --dataset-name terminal-bench-core \
        --agent-import-path gugo_harbor_agent:GugoTerminalBenchAgent \
        --model-name magpie:auto/gpt-6.1-sol
"""

from __future__ import annotations

import asyncio
import dataclasses
import json
import os
import shlex
import shutil
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    from harbor.agents.base import BaseAgent as _HarborBaseAgent  # type: ignore
except Exception:
    class _HarborBaseAgent:  # pragma: no cover - fallback when harbor is not installed
        def __init__(self, logs_dir: Path, model_name: Optional[str] = None, **kwargs: Any) -> None:
            self.logs_dir = Path(logs_dir)
            self.model_name = model_name
            self.kwargs = kwargs

try:
    from terminal_bench.agents.base import (  # type: ignore
        AgentResult as _TbAgentResult,
        BaseAgent as _TbBaseAgent,
    )
except Exception:
    @dataclasses.dataclass
    class _TbAgentResult:  # pragma: no cover - fallback when terminal-bench 1.x is not installed
        total_input_tokens: int = 0
        total_output_tokens: int = 0
        failure_mode: str = "unset"
        timestamped_markers: List[Tuple[float, str]] = dataclasses.field(default_factory=list)

    class _TbBaseAgent:  # pragma: no cover
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs


ADAPTER_VERSION = "1.0.0"
TERMINAL_EVENT_TYPES = {
    "turn.completed",
    "turn.failed",
    "turn.cancelled",
    "turn.paused",
    "turn.blocked",
    "turn.interrupted",
}


def resolve_repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def split_provider_and_model(model_name: Optional[str], default_provider: str = "") -> Tuple[str, str]:
    raw = str(model_name or "").strip()
    if not raw:
        return default_provider, ""
    if ":" in raw and not raw.startswith("http"):
        provider, model = raw.split(":", 1)
        return provider.strip(), model.strip()
    if default_provider:
        return default_provider, raw
    return "", raw


def parse_gugo_jsonl_telemetry(stdout: str, duration_ms: int = 0, exit_code: Optional[int] = None) -> Dict[str, Any]:
    events: List[Dict[str, Any]] = []
    for line in str(stdout or "").splitlines():
        trimmed = line.strip()
        if not trimmed:
            continue
        try:
            obj = json.loads(trimmed)
            if isinstance(obj, dict):
                events.append(obj)
        except Exception:
            continue

    terminal: Optional[Dict[str, Any]] = None
    started_payload: Dict[str, Any] = {}
    tool_calls = 0
    tool_failures = 0
    wire_prefix_changes = 0
    wire_tool_schema_changes = 0
    model_requests = 0
    model_failures = 0
    first_model_start: Optional[float] = None
    first_signal_at: Optional[float] = None

    for event in events:
        etype = str(event.get("type") or "")
        payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
        created_at = event.get("createdAt")
        if etype == "turn.started" and not started_payload:
            started_payload = payload
        if etype in TERMINAL_EVENT_TYPES:
            terminal = event
        elif etype == "tool.call":
            tool_calls += 1
            if first_signal_at is None and isinstance(created_at, (int, float)):
                first_signal_at = float(created_at)
        elif etype == "tool.completed":
            if payload.get("ok") is False or payload.get("failure"):
                tool_failures += 1
        elif etype == "model.phase":
            phase = payload.get("phase")
            if phase == "started" and first_model_start is None and isinstance(created_at, (int, float)):
                first_model_start = float(created_at)
            elif phase == "completed":
                model_requests += 1
            elif phase == "failed":
                model_failures += 1
            elif phase == "wire_prepared":
                diag = payload.get("wireDiagnostics") if isinstance(payload.get("wireDiagnostics"), dict) else {}
                if diag.get("prefixChanged") is True:
                    wire_prefix_changes += 1
                if diag.get("toolsChanged") is True:
                    wire_tool_schema_changes += 1
        elif etype in ("assistant.delta", "reasoning.delta"):
            if first_signal_at is None and isinstance(created_at, (int, float)):
                first_signal_at = float(created_at)

    terminal_payload = terminal.get("payload") if isinstance(terminal, dict) and isinstance(terminal.get("payload"), dict) else {}
    usage = terminal_payload.get("turnModelUsage") or terminal_payload.get("usage") or {}
    if not isinstance(usage, dict):
        usage = {}

    def _int_or_zero(value: Any) -> int:
        try:
            return max(0, int(value))
        except Exception:
            return 0

    first_token_ms: Optional[int] = None
    if first_model_start is not None and first_signal_at is not None:
        first_token_ms = max(0, int(round(first_signal_at - first_model_start)))

    return {
        "adapter_version": ADAPTER_VERSION,
        "terminal_type": terminal.get("type") if isinstance(terminal, dict) else None,
        "exit_code": exit_code,
        "duration_ms": max(0, int(duration_ms)),
        "model_name": started_payload.get("modelName") or started_payload.get("model"),
        "model_provider_id": started_payload.get("modelProviderId"),
        "model_requests": model_requests,
        "model_failures": model_failures,
        "tool_calls": tool_calls,
        "tool_failures": tool_failures,
        "wire_prefix_changes": wire_prefix_changes,
        "wire_tool_schema_changes": wire_tool_schema_changes,
        "prompt_tokens": _int_or_zero(usage.get("promptTokens")),
        "cache_hit_tokens": _int_or_zero(usage.get("cacheHitTokens")),
        "completion_tokens": _int_or_zero(usage.get("completionTokens")),
        "first_token_ms": first_token_ms,
        "event_count": len(events),
    }


def build_gugo_cli_command(
    instruction: str,
    cwd: str,
    *,
    node_bin: Optional[str] = None,
    cli_path: Optional[str] = None,
    provider: str = "",
    model: str = "",
    mode: str = "bypass",
    timeout_ms: int = 900_000,
) -> List[str]:
    resolved_node = node_bin or os.environ.get("GUGO_NODE_BIN") or shutil.which("node") or "node"
    resolved_cli = cli_path or str(resolve_repo_root() / "bin" / "yma-cli.js")
    cmd = [
        resolved_node,
        resolved_cli,
        "run",
        "--cwd",
        str(cwd),
        "--mode",
        str(mode),
    ]
    if provider:
        cmd.extend(["--provider", provider])
    if model:
        cmd.extend(["--model", model])
    cmd.extend(["--timeout", str(int(timeout_ms)), "--output", "jsonl", "--", instruction])
    return cmd


def _shell_join(argv: List[str]) -> str:
    return " ".join(shlex.quote(arg) for arg in argv)


class GugoHarborAgent(_HarborBaseAgent):
    """Harbor / Terminal-Bench 2.0 compliant agent wrapping Gugo's headless CLI."""

    def __init__(
        self,
        logs_dir: Path,
        model_name: Optional[str] = None,
        *,
        provider: str = "",
        mode: str = "bypass",
        timeout_ms: int = 900_000,
        execution_mode: str = "environment",
        node_bin: Optional[str] = None,
        cli_path: Optional[str] = None,
        container_gugo_bin: str = "gugo",
        **kwargs: Any,
    ) -> None:
        super().__init__(logs_dir=Path(logs_dir), model_name=model_name, **kwargs)
        self.logs_dir = Path(logs_dir)
        self.provider, self.resolved_model = split_provider_and_model(model_name, default_provider=provider)
        self.mode = mode
        self.timeout_ms = int(timeout_ms)
        self.execution_mode = execution_mode
        self.node_bin = node_bin
        self.cli_path = cli_path
        self.container_gugo_bin = container_gugo_bin

    @staticmethod
    def name() -> str:
        return "gugo"

    def version(self) -> str:
        return ADAPTER_VERSION

    async def setup(self, environment: Any) -> None:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        if self.execution_mode == "host":
            return
        if not callable(getattr(environment, "exec", None)):
            raise RuntimeError("Harbor environment must provide exec() for the Gugo CLI")
        probe = await environment.exec(_shell_join(["command", "-v", self.container_gugo_bin]))
        if getattr(probe, "return_code", getattr(probe, "exit_code", None)) != 0:
            raise RuntimeError(f"Install {self.container_gugo_bin} in the Harbor environment before running tasks")

    async def run(self, instruction: str, environment: Any, context: Any) -> None:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        started = time.monotonic()
        stdout = ""
        stderr = ""
        exit_code: Optional[int] = None

        if self.execution_mode == "host":
            cwd = str(getattr(environment, "workspace_dir", None) or os.getcwd())
            data_dir = tempfile.mkdtemp(prefix="gugo-harbor-data-")
            try:
                argv = build_gugo_cli_command(
                    instruction,
                    cwd,
                    node_bin=self.node_bin,
                    cli_path=self.cli_path,
                    provider=self.provider,
                    model=self.resolved_model,
                    mode=self.mode,
                    timeout_ms=self.timeout_ms,
                )
                env = dict(os.environ)
                env["APP_DATA_DIR"] = data_dir
                env.setdefault("GUGO_HOME", str(Path.home() / ".gugo"))
                env["GUGO_LOAD_DOTENV"] = "0"
                proc = await asyncio.to_thread(
                    subprocess.run,
                    argv,
                    cwd=cwd,
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=max(30, int(self.timeout_ms / 1000) + 15),
                )
                stdout = proc.stdout or ""
                stderr = proc.stderr or ""
                exit_code = proc.returncode
            finally:
                shutil.rmtree(data_dir, ignore_errors=True)
        else:
            container_cmd = [
                self.container_gugo_bin,
                "run",
                "--cwd",
                ".",
                "--mode",
                self.mode,
            ]
            if self.provider:
                container_cmd.extend(["--provider", self.provider])
            if self.resolved_model:
                container_cmd.extend(["--model", self.resolved_model])
            container_cmd.extend(["--timeout", str(self.timeout_ms), "--output", "jsonl", "--", instruction])
            exec_result = await environment.exec(_shell_join(container_cmd))
            stdout = str(getattr(exec_result, "stdout", "") or "")
            stderr = str(getattr(exec_result, "stderr", "") or "")
            exit_code = getattr(exec_result, "return_code", getattr(exec_result, "exit_code", 0))

        duration_ms = int((time.monotonic() - started) * 1000)
        telemetry = parse_gugo_jsonl_telemetry(stdout, duration_ms=duration_ms, exit_code=exit_code)

        (self.logs_dir / "gugo_events.jsonl").write_text(stdout, encoding="utf-8")
        if stderr:
            (self.logs_dir / "gugo_stderr.log").write_text(stderr, encoding="utf-8")
        (self.logs_dir / "gugo_telemetry.json").write_text(
            json.dumps(telemetry, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )

        if context is not None:
            if hasattr(context, "n_input_tokens"):
                context.n_input_tokens = telemetry["prompt_tokens"]
            if hasattr(context, "n_cache_tokens"):
                context.n_cache_tokens = telemetry["cache_hit_tokens"]
            if hasattr(context, "n_output_tokens"):
                context.n_output_tokens = telemetry["completion_tokens"]
            metadata = getattr(context, "metadata", None)
            if isinstance(metadata, dict):
                metadata["gugo_telemetry"] = telemetry
            elif hasattr(context, "metadata"):
                setattr(context, "metadata", {"gugo_telemetry": telemetry})


class GugoTerminalBenchAgent(_TbBaseAgent):
    """Terminal-Bench 1.x TmuxSession compliant agent wrapping Gugo."""

    def __init__(
        self,
        model_name: Optional[str] = None,
        *,
        provider: str = "",
        mode: str = "bypass",
        timeout_ms: int = 900_000,
        container_gugo_bin: str = "gugo",
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.provider, self.resolved_model = split_provider_and_model(model_name, default_provider=provider)
        self.mode = mode
        self.timeout_ms = int(timeout_ms)
        self.container_gugo_bin = container_gugo_bin

    @staticmethod
    def name() -> str:
        return "gugo"

    def perform_task(
        self,
        instruction: str,
        session: Any,
        logging_dir: Optional[Path] = None,
    ) -> Any:
        started = time.monotonic()
        marker = f"__GUGO_TB_DONE_{uuid.uuid4().hex[:10]}__"
        out_file = f"/tmp/gugo_tb_{uuid.uuid4().hex[:8]}.jsonl"

        cmd_parts = [
            self.container_gugo_bin,
            "run",
            "--cwd",
            ".",
            "--mode",
            self.mode,
        ]
        if self.provider:
            cmd_parts.extend(["--provider", self.provider])
        if self.resolved_model:
            cmd_parts.extend(["--model", self.resolved_model])
        cmd_parts.extend(["--timeout", str(self.timeout_ms), "--output", "jsonl", "--", instruction])

        shell_line = f"{_shell_join(cmd_parts)} > {shlex.quote(out_file)} 2>&1; printf '\\n{marker}:%s\\n' \"$?\""
        session.send_keys([shell_line, "Enter"], block=True)
        pane = str(session.capture_pane() or "")

        exit_code: Optional[int] = None
        for line in reversed(pane.splitlines()):
            if line.startswith(f"{marker}:"):
                try:
                    exit_code = int(line.split(":", 1)[1].strip())
                except Exception:
                    exit_code = None
                break

        session.send_keys([f"cat {shlex.quote(out_file)} && rm -f {shlex.quote(out_file)}", "Enter"], block=True)
        captured_jsonl = str(session.capture_pane() or "")
        duration_ms = int((time.monotonic() - started) * 1000)
        telemetry = parse_gugo_jsonl_telemetry(captured_jsonl, duration_ms=duration_ms, exit_code=exit_code)

        if logging_dir is not None:
            log_path = Path(logging_dir)
            log_path.mkdir(parents=True, exist_ok=True)
            (log_path / "gugo_telemetry.json").write_text(
                json.dumps(telemetry, indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
            (log_path / "gugo_tmux_capture.log").write_text(captured_jsonl, encoding="utf-8")

        failure_mode = "none" if (exit_code == 0 and telemetry["terminal_type"] == "turn.completed") else "agent_execution_error"
        return _TbAgentResult(
            total_input_tokens=telemetry["prompt_tokens"],
            total_output_tokens=telemetry["completion_tokens"],
            failure_mode=failure_mode,
        )
