"""In-memory fake host for testing Python plugins over the real JSON-RPC wire protocol (like FakePluginHost in C#)."""

from __future__ import annotations

import base64
import io
import json
import queue
import threading
from typing import Any, Dict, List, Optional

from .commented_json import parse_commented_json, stringify_commented_json
from .plugin_worker_host import PluginDefinition, PluginWorkerHost
from .wiki_text_helpers import content_version_hex


class _LineQueueReader:
    def __init__(self) -> None:
        self._lines: "queue.Queue[Optional[str]]" = queue.Queue()

    def put(self, line: Optional[str]) -> None:
        self._lines.put(line)

    def __iter__(self) -> "_LineQueueReader":
        return self

    def __next__(self) -> str:
        line = self._lines.get()
        if line is None:
            raise StopIteration
        return line


class _LineQueueWriter:
    def __init__(self) -> None:
        self.lines: "queue.Queue[str]" = queue.Queue()
        self._buffer = ""

    def write(self, text: str) -> None:
        self._buffer += text
        while "\n" in self._buffer:
            line, self._buffer = self._buffer.split("\n", 1)
            self.lines.put(line)

    def flush(self) -> None:
        pass


class FakePluginHost:
    def __init__(self) -> None:
        self.wiki_pages: Dict[str, str] = {}
        self.managed_files: Dict[str, str] = {}
        self.staging: Dict[str, Any] = {}
        self.state: Dict[str, Any] = {}
        self.submitted_batches: List[Dict[str, Any]] = []
        self.submitted_changes: List[Dict[str, Any]] = []
        self.written_media: Dict[str, str] = {}
        self.logs: List[Dict[str, Any]] = []
        self.progress: List[Dict[str, Any]] = []

    def run_plugin_once(
        self,
        definition: PluginDefinition,
        plugin_id: str,
        project_path: str,
        configuration: Optional[Dict[str, Any]] = None,
        command: str = "run",
        dry_run: bool = False,
        input: Optional[Dict[str, Any]] = None,
        timeout: float = 30.0,
    ) -> Dict[str, Any]:
        to_plugin = _LineQueueReader()
        from_plugin = _LineQueueWriter()
        host = PluginWorkerHost(definition, to_plugin, from_plugin, io.StringIO())
        worker = threading.Thread(target=host.run, daemon=True)
        worker.start()

        def send(message: Dict[str, Any]) -> None:
            to_plugin.put(json.dumps({"jsonrpc": "2.0", **message}) + "\n")

        def next_message() -> Dict[str, Any]:
            return json.loads(from_plugin.lines.get(timeout=timeout))

        send({"id": 1, "method": "initialize", "params": {"protocolVersion": 1, "pluginId": plugin_id, "projectPath": project_path}})
        next_message()
        send({
            "id": 2,
            "method": "run.start",
            "params": {
                "runId": "run_test_1",
                "command": command,
                "dryRun": dry_run,
                "projectPath": project_path,
                "configuration": configuration or {},
                "input": input or {},
            },
        })

        finish: Dict[str, Any] = {}
        while True:
            message = next_message()
            method = message.get("method")
            if method is None:
                continue
            params = message.get("params") or {}
            if method == "run.progress":
                self.progress.append(params)
                continue
            if method == "run.log":
                self.logs.append(params)
                continue
            if "id" not in message:
                continue
            result = self._answer(method, params)
            send({"id": message["id"], "result": result})
            if method == "run.finish":
                finish = params
                break

        send({"method": "shutdown", "params": {}})
        to_plugin.put(None)
        worker.join(timeout=5)
        return finish

    def _answer(self, method: str, params: Dict[str, Any]) -> Any:
        if method == "state.read":
            return {"state": self.state}
        if method == "state.write":
            self.state = dict(params.get("state") or {})
            return {"ok": True}
        if method == "wiki.list":
            return {"paths": sorted(self.wiki_pages)}
        if method == "wiki.read":
            content = self.wiki_pages.get(params["path"], "")
            return {"path": params["path"], "content": content, "version": content_version_hex(content)}
        if method == "wiki.search":
            return {"results": []}
        if method == "wiki.graph":
            return {"path": params.get("path"), "neighbors": []}
        if method == "wiki.readiness":
            return {"pages": []}
        if method == "wiki.writeMedia":
            self.written_media[params["path"]] = params["base64"]
            return {"path": params["path"], "written": True}
        if method == "models.generate":
            return {"text": "Generated text", "role": params.get("role", "light"), "provider": "fake", "model": "fake-model"}
        if method == "models.describeImage":
            return {"text": "Image description", "role": "vision", "provider": "fake", "model": "fake-vision"}
        if method == "changes.submit":
            results = []
            for change in params.get("changes") or []:
                self.submitted_changes.append(change)
                if change.get("action", "write") == "delete":
                    self.wiki_pages.pop(change["path"], None)
                elif change.get("content") is not None:
                    self.wiki_pages[change["path"]] = change["content"]
                results.append({"path": change["path"], "outcome": "written"})
            return {"results": results}
        if method == "index.register":
            return {"pagesWritten": 0}
        if method == "sources.submit":
            self.submitted_batches.append(params)
            receipts = [
                {"id": r["id"], "path": r.get("relativePath") or r["id"], "status": "accepted"}
                for r in params.get("records") or []
            ]
            return {"receipts": receipts, "checkpoint": params.get("checkpoint"), "deletedPaths": [], "heldDeletions": [], "warnings": []}
        if method == "sources.status":
            return {"path": params.get("path"), "accepted": False, "processed": False, "searchable": False}
        if method == "sources.triage":
            decisions = [
                {
                    "id": c["id"],
                    "action": "high",
                    "redactedContent": c.get("content", ""),
                    "verdict": {"scope": "work", "value": "high", "by": "deterministic"},
                }
                for c in params.get("candidates") or []
            ]
            return {"decisions": decisions}
        if method == "staging.read":
            return {"item": self.staging.get(params["id"])}
        if method == "staging.write":
            self.staging[params["id"]] = params
            return {"item": params}
        if method == "staging.list":
            return {"items": list(self.staging.values())}
        if method == "attachments.process":
            return {"name": params["name"], "keep": True, "kind": "text", "summary": "Processed attachment"}
        if method == "files.read":
            text = self.managed_files.get(params["id"], "{}")
            return {"id": params["id"], "path": params["id"], "exists": params["id"] in self.managed_files, "text": text, "data": parse_commented_json(text)}
        if method == "files.write":
            previous = self.managed_files.get(params["id"])
            text = stringify_commented_json(params.get("data"), existing_text=previous)
            self.managed_files[params["id"]] = text
            return {"id": params["id"], "path": params["id"], "text": text, "data": parse_commented_json(text)}
        if method == "run.finish":
            return {"ok": True}
        raise ValueError(f"FakePluginHost does not answer {method}")

    def media_bytes(self, path: str) -> bytes:
        return base64.b64decode(self.written_media[path])
