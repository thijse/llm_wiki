"""Newline-delimited JSON-RPC 2.0 loop for Python plugins (the counterpart of startPluginWorker / PluginWorkerHost).

Reads host messages on a background thread, so run.cancel and host replies arrive while a command runs.
"""

from __future__ import annotations

import itertools
import json
import sys
import threading
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Optional, TextIO, Union

from .plugin_models import PluginCommandOutput, PluginConfigurationError, PluginHealthStatus, to_wire
from .plugin_run_context import PluginRunContext

PROTOCOL_VERSION = 1

PluginCommand = Callable[[PluginRunContext], Optional[PluginCommandOutput]]


@dataclass
class PluginDefinition:
    commands: Dict[str, PluginCommand]
    health_check: Optional[Callable[[str], PluginHealthStatus]] = None
    # Receives (project_path, events, paths, state); returns {"action": "run" | "defer" | "ignore", ...}.
    evaluate_events: Optional[Callable[[str, list, list, dict], Dict[str, Any]]] = None
    extra: Dict[str, Any] = field(default_factory=dict)


def define_plugin(
    commands: Dict[str, PluginCommand],
    health_check: Optional[Callable[[str], PluginHealthStatus]] = None,
    evaluate_events: Optional[Callable[[str, list, list, dict], Dict[str, Any]]] = None,
) -> PluginDefinition:
    return PluginDefinition(commands=commands, health_check=health_check, evaluate_events=evaluate_events)


class PluginCancelledError(Exception):
    """Raised by host calls after run.cancel, so a command stops at its next host call."""


class PluginWorkerHost:
    def __init__(
        self,
        definition: PluginDefinition,
        input_stream: Optional[TextIO] = None,
        output_stream: Optional[TextIO] = None,
        error_stream: Optional[TextIO] = None,
    ) -> None:
        self._definition = definition
        self._input = input_stream or sys.stdin
        self._output = output_stream or sys.stdout
        self._error = error_stream or sys.stderr
        self._write_lock = threading.Lock()
        self._pending_lock = threading.Lock()
        self._pending: Dict[str, Dict[str, Any]] = {}
        self._ids = itertools.count(1)
        self._cancel = threading.Event()
        self._done = threading.Event()
        self._plugin_id = ""
        self._project_path = ""
        self._run_thread: Optional[threading.Thread] = None

    def run(self) -> int:
        reader = threading.Thread(target=self._read_loop, daemon=True)
        reader.start()
        self._done.wait()
        if self._run_thread is not None:
            self._run_thread.join(timeout=2)
        return 0

    def _read_loop(self) -> None:
        for raw in self._input:
            line = raw.strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError as exc:
                self._error.write(f"[plugin-sdk] unreadable message: {exc}\n")
                continue
            if isinstance(message, dict):
                self._handle(message)
        self._cancel.set()
        self._done.set()

    def _write(self, message: Dict[str, Any]) -> None:
        line = json.dumps(message, separators=(",", ":"), ensure_ascii=False)
        with self._write_lock:
            self._output.write(line + "\n")
            self._output.flush()

    def _reply(self, msg_id: Any, result: Any) -> None:
        self._write({"jsonrpc": "2.0", "id": msg_id, "result": to_wire(result)})

    def _reply_error(self, msg_id: Any, code: int, text: str) -> None:
        self._write({"jsonrpc": "2.0", "id": msg_id, "error": {"code": code, "message": text}})

    def _notify(self, method: str, params: Dict[str, Any]) -> None:
        self._write({"jsonrpc": "2.0", "method": method, "params": params})

    def request(self, method: str, params: Any, honor_cancel: bool = True) -> Any:
        if honor_cancel and self._cancel.is_set():
            raise PluginCancelledError("Run cancelled")
        req_id = f"py:{next(self._ids)}"
        slot: Dict[str, Any] = {"event": threading.Event()}
        with self._pending_lock:
            self._pending[req_id] = slot
        self._write({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}})
        while not slot["event"].wait(timeout=0.1):
            if self._done.is_set() or (honor_cancel and self._cancel.is_set()):
                with self._pending_lock:
                    self._pending.pop(req_id, None)
                raise PluginCancelledError("Run cancelled")
        if "error" in slot:
            error = slot["error"] if isinstance(slot["error"], dict) else {}
            raise RuntimeError(error.get("message", "Host RPC error"))
        return slot.get("result")

    def _handle(self, message: Dict[str, Any]) -> None:
        method = message.get("method")
        msg_id = message.get("id")
        if method is None and msg_id is not None:
            with self._pending_lock:
                slot = self._pending.pop(str(msg_id), None)
            if slot is not None:
                if "error" in message:
                    slot["error"] = message["error"]
                else:
                    slot["result"] = message.get("result")
                slot["event"].set()
            return

        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        if method == "initialize":
            if params.get("protocolVersion") != PROTOCOL_VERSION:
                self._reply_error(
                    msg_id,
                    -32600,
                    f"Protocol version mismatch: host sent {params.get('protocolVersion')}, "
                    f"Python SDK expects {PROTOCOL_VERSION}",
                )
                return
            self._plugin_id = str(params.get("pluginId") or "")
            self._project_path = str(params.get("projectPath") or "")
            self._reply(msg_id, {"protocolVersion": PROTOCOL_VERSION, "ready": True})
        elif method == "health.check":
            threading.Thread(target=self._health_check, args=(msg_id, params), daemon=True).start()
        elif method == "events.evaluate":
            self._evaluate(msg_id, params)
        elif method == "run.start":
            self._run_start(msg_id, params)
        elif method == "run.cancel":
            self._cancel.set()
        elif method == "shutdown":
            self._cancel.set()
            self._done.set()
        elif msg_id is not None:
            self._reply_error(msg_id, -32601, f'Unknown method "{method}"')

    def _health_check(self, msg_id: Any, params: Dict[str, Any]) -> None:
        project_path = str(params.get("projectPath") or self._project_path)
        try:
            check = self._definition.health_check
            self._reply(msg_id, check(project_path) if check else PluginHealthStatus(healthy=True))
        except Exception as exc:  # A failing check is a health result, not a crash.
            self._reply(msg_id, PluginHealthStatus(healthy=False, reason=str(exc)))

    def _evaluate(self, msg_id: Any, params: Dict[str, Any]) -> None:
        evaluate = self._definition.evaluate_events
        if evaluate is None:
            self._reply(msg_id, {"action": "run"})
            return
        try:
            self._reply(
                msg_id,
                evaluate(
                    str(params.get("projectPath") or self._project_path),
                    list(params.get("events") or []),
                    [p for p in params.get("paths") or [] if isinstance(p, str)],
                    params.get("state") if isinstance(params.get("state"), dict) else {},
                ),
            )
        except Exception as exc:
            self._reply_error(msg_id, -32603, str(exc))

    def _run_start(self, msg_id: Any, params: Dict[str, Any]) -> None:
        command = str(params.get("command") or "run")
        handler = self._definition.commands.get(command)
        if handler is None:
            self._reply_error(msg_id, -32601, f'Unknown plugin command "{command}"')
            return

        def string_map(key: str) -> Dict[str, str]:
            raw = params.get(key)
            return {k: v for k, v in raw.items() if isinstance(v, str)} if isinstance(raw, dict) else {}

        ctx = PluginRunContext(
            run_id=str(params.get("runId") or "run"),
            plugin_id=self._plugin_id,
            command=command,
            dry_run=params.get("dryRun") is True,
            project_path=str(params.get("projectPath") or self._project_path),
            config=params.get("configuration") if isinstance(params.get("configuration"), dict) else {},
            prompts=string_map("prompts"),
            credentials=string_map("credentials"),
            input=params.get("input") if isinstance(params.get("input"), dict) else {},
            signal=self._cancel,
            request=self.request,
            notify=self._notify,
            trigger=str(params.get("trigger") or ""),
        )
        self._reply(msg_id, {"accepted": True})
        self._run_thread = threading.Thread(target=self._execute, args=(handler, ctx), daemon=True)
        self._run_thread.start()

    def _finish(self, payload: Union[PluginCommandOutput, Dict[str, Any]]) -> None:
        self.request("run.finish", to_wire(payload), honor_cancel=False)

    def _execute(self, handler: PluginCommand, ctx: PluginRunContext) -> None:
        try:
            output = handler(ctx) or PluginCommandOutput()
            if not self._cancel.is_set():
                self._finish(output)
        except PluginCancelledError:
            return
        except PluginConfigurationError as exc:
            self._safe_finish({"summary": "Waiting for setup", "needsAttention": str(exc)})
        except Exception as exc:
            if self._cancel.is_set():
                return
            self._safe_finish({"summary": "Run failed", "error": str(exc)})

    def _safe_finish(self, payload: Dict[str, Any]) -> None:
        try:
            self._finish(payload)
        except Exception as exc:
            self._error.write(f"[{self._plugin_id or 'plugin'}] {payload.get('summary')}: {exc}\n")
            self._error.flush()


def start_plugin_worker(definition: PluginDefinition) -> None:
    """Runs the plugin until the host shuts it down. Call this at the bottom of worker.py."""
    sys.exit(PluginWorkerHost(definition).run())
