"""Run context handed to Python plugins.

Mirrors PluginRunContext in src/plugin-sdk/index.ts: ``ctx.wiki.read(path)`` in TypeScript is
``ctx.wiki.read(path)`` here too, and ``context.Wiki.ReadAsync(path)`` in C#.
"""

from __future__ import annotations

import base64
import datetime as _dt
import threading
from typing import Any, Callable, Dict, List, Optional, Union

from .plugin_models import (
    PluginAttachmentResult,
    PluginChange,
    PluginChangeReceipt,
    PluginIndexEntry,
    PluginManagedFile,
    PluginMediaWriteResult,
    PluginModelResult,
    PluginPageRead,
    PluginRecentChange,
    PluginSourceBatchRequest,
    PluginSourceBatchResult,
    PluginStagingItem,
    PluginTriageCandidate,
    PluginTriageDecision,
    PluginTriageRequest,
    from_wire,
    to_wire,
)

PluginRequest = Callable[[str, Any], Any]
PluginNotify = Callable[[str, Dict[str, Any]], None]


class PluginWikiService:
    def __init__(self, request: PluginRequest) -> None:
        self._request = request

    def list(self) -> List[str]:
        reply = self._request("wiki.list", {})
        return [p for p in (reply or {}).get("paths") or [] if isinstance(p, str)]

    def read(self, path: str) -> PluginPageRead:
        page = from_wire(PluginPageRead, self._request("wiki.read", {"path": path}))
        page.recent_changes = [
            from_wire(PluginRecentChange, r) for r in page.recent_changes or [] if isinstance(r, dict)
        ]
        return page

    def search(
        self,
        query: str,
        top_k: Optional[int] = None,
        include_content: Optional[bool] = None,
        method: Optional[str] = None,
        types: Optional[List[str]] = None,
        folders: Optional[List[str]] = None,
        date_from: Optional[str] = None,
        date_to: Optional[str] = None,
    ) -> Any:
        params = {
            "query": query,
            "topK": top_k,
            "includeContent": include_content,
            "method": method,
            "types": types,
            "folders": folders,
            "dateFrom": date_from,
            "dateTo": date_to,
        }
        return self._request("wiki.search", {k: v for k, v in params.items() if v is not None})

    def graph(self, path: str) -> Any:
        return self._request("wiki.graph", {"path": path})

    def readiness(self, paths: List[str]) -> Any:
        return self._request("wiki.readiness", {"paths": paths})

    def write_media(self, path: str, data: bytes) -> PluginMediaWriteResult:
        reply = self._request("wiki.writeMedia", {"path": path, "base64": base64.b64encode(data).decode("ascii")})
        reply = reply or {}
        return PluginMediaWriteResult(
            path=reply.get("path", path),
            written=reply.get("written") is True,
            unchanged=reply.get("unchanged") is True,
            dry_run=reply.get("dryRun") is True,
        )


def _model_result(reply: Any, fallback_role: str) -> PluginModelResult:
    data = reply if isinstance(reply, dict) else {}
    return PluginModelResult(
        text=str(data.get("text", "")),
        role=str(data.get("role", fallback_role)),
        provider=str(data.get("provider", "")),
        model=str(data.get("model", "")),
    )


class PluginModelsService:
    def __init__(self, request: PluginRequest) -> None:
        self._request = request

    def generate(
        self,
        user_prompt: str,
        system_prompt: Optional[str] = None,
        role: str = "light",
        data_class: str = "internal",
        max_tokens: Optional[int] = None,
    ) -> PluginModelResult:
        params = {
            "role": role,
            "systemPrompt": system_prompt,
            "userPrompt": user_prompt,
            "dataClass": data_class,
            "maxTokens": max_tokens,
        }
        reply = self._request("models.generate", {k: v for k, v in params.items() if v is not None})
        return _model_result(reply, role)

    def describe_image(
        self,
        image: bytes,
        mime_type: str = "image/png",
        prompt: Optional[str] = None,
        data_class: str = "internal",
        max_tokens: Optional[int] = None,
    ) -> PluginModelResult:
        params = {
            "imageBase64": base64.b64encode(image).decode("ascii"),
            "mimeType": mime_type,
            "prompt": prompt,
            "dataClass": data_class,
            "maxTokens": max_tokens,
        }
        reply = self._request("models.describeImage", {k: v for k, v in params.items() if v is not None})
        return _model_result(reply, "vision")


class PluginChangesService:
    def __init__(self, request: PluginRequest) -> None:
        self._request = request

    def submit(self, changes: List[PluginChange], default_mode: Optional[str] = None) -> List[PluginChangeReceipt]:
        params: Dict[str, Any] = {"changes": to_wire(changes)}
        if default_mode:
            params["defaultMode"] = default_mode
        reply = self._request("changes.submit", params) or {}
        return [from_wire(PluginChangeReceipt, r) for r in reply.get("results") or [] if isinstance(r, dict)]


class PluginIndexService:
    def __init__(self, request: PluginRequest) -> None:
        self._request = request

    def register(self, entries: List[PluginIndexEntry]) -> int:
        """Replaces all of this plugin's entries in index.md and overview.md; returns the pages written."""
        reply = self._request("index.register", {"entries": to_wire(entries)}) or {}
        count = reply.get("pagesWritten")
        return count if isinstance(count, int) else 0


class PluginSourcesService:
    def __init__(self, request: PluginRequest) -> None:
        self._request = request

    def submit(self, batch: PluginSourceBatchRequest) -> PluginSourceBatchResult:
        return PluginSourceBatchResult.from_wire(self._request("sources.submit", to_wire(batch)))

    def status(self, path_or_id: str) -> Any:
        return self._request("sources.status", {"path": path_or_id})

    def triage(
        self,
        candidates: Union[List[PluginTriageCandidate], PluginTriageRequest],
        use_ai: bool = False,
    ) -> List[PluginTriageDecision]:
        """Asks the host to triage the candidates; pass a PluginTriageRequest for a prompt, mode or role."""
        request = candidates if isinstance(candidates, PluginTriageRequest) else PluginTriageRequest(candidates, use_ai)
        reply = self._request("sources.triage", to_wire(request)) or {}
        return [PluginTriageDecision.from_wire(d) for d in reply.get("decisions") or [] if isinstance(d, dict)]


class PluginStagingService:
    def __init__(self, request: PluginRequest) -> None:
        self._request = request

    def read(self, id: str) -> Optional[PluginStagingItem]:
        item = (self._request("staging.read", {"id": id}) or {}).get("item")
        return from_wire(PluginStagingItem, item) if isinstance(item, dict) else None

    def write(self, record: PluginStagingItem) -> None:
        self._request("staging.write", to_wire(record))

    def list(self) -> List[PluginStagingItem]:
        items = (self._request("staging.list", {}) or {}).get("items") or []
        return [from_wire(PluginStagingItem, i) for i in items if isinstance(i, dict)]


class PluginAttachmentsService:
    def __init__(self, request: PluginRequest) -> None:
        self._request = request

    def process(
        self,
        name: str,
        data: Optional[bytes] = None,
        text_content: Optional[str] = None,
        mime_type: Optional[str] = None,
        data_class: str = "internal",
    ) -> PluginAttachmentResult:
        params = {
            "name": name,
            "mimeType": mime_type,
            "base64": base64.b64encode(data).decode("ascii") if data is not None else None,
            "textContent": text_content,
            "sizeBytes": len(data) if data is not None else None,
            "dataClass": data_class,
        }
        reply = self._request("attachments.process", {k: v for k, v in params.items() if v is not None})
        return from_wire(PluginAttachmentResult, reply)


class PluginFilesService:
    def __init__(self, request: PluginRequest) -> None:
        self._request = request

    @staticmethod
    def _managed_file(reply: Any, id: str) -> PluginManagedFile:
        if not isinstance(reply, dict) or not isinstance(reply.get("text"), str):
            raise RuntimeError(f'Invalid files reply for "{id}"')
        return PluginManagedFile(
            id=reply.get("id", id),
            path=reply.get("path", id),
            exists=reply.get("exists") is not False,
            text=reply["text"],
            data=reply.get("data"),
        )

    def read(self, id: str) -> PluginManagedFile:
        return self._managed_file(self._request("files.read", {"id": id}), id)

    def write(self, id: str, data: Any) -> PluginManagedFile:
        return self._managed_file(self._request("files.write", {"id": id, "data": data}), id)


class PluginStateService:
    def __init__(self, request: PluginRequest) -> None:
        self._request = request

    def read(self) -> Dict[str, Any]:
        state = (self._request("state.read", {}) or {}).get("state")
        return state if isinstance(state, dict) else {}

    def write(self, next_state: Dict[str, Any]) -> None:
        self._request("state.write", {"state": next_state})


class PluginRunContext:
    def __init__(
        self,
        run_id: str,
        plugin_id: str,
        command: str,
        dry_run: bool,
        project_path: str,
        config: Dict[str, Any],
        prompts: Dict[str, str],
        credentials: Dict[str, str],
        input: Dict[str, Any],
        signal: threading.Event,
        request: PluginRequest,
        notify: PluginNotify,
        trigger: str = "",
    ) -> None:
        # Why the run started, for example "manual", "preview" or an event such as "after ingest".
        self.trigger = trigger
        self.run_id = run_id
        self.plugin_id = plugin_id
        self.command = command
        self.dry_run = dry_run
        self.project_path = project_path
        self.config = config
        self.prompts = prompts
        self.credentials = credentials
        self.input = input
        # Set when the host sends run.cancel; check ``ctx.signal.is_set()`` inside loops.
        self.signal = signal
        self._notify = notify
        self.wiki = PluginWikiService(request)
        self.models = PluginModelsService(request)
        self.changes = PluginChangesService(request)
        self.index = PluginIndexService(request)
        self.sources = PluginSourcesService(request)
        self.staging = PluginStagingService(request)
        self.attachments = PluginAttachmentsService(request)
        self.files = PluginFilesService(request)
        self.state = PluginStateService(request)

    def progress(
        self,
        message: Optional[str] = None,
        completed: Optional[int] = None,
        total: Optional[int] = None,
        stats: Optional[Dict[str, float]] = None,
    ) -> None:
        params = {"runId": self.run_id, "message": message, "completed": completed, "total": total, "stats": stats}
        self._notify("run.progress", {k: v for k, v in params.items() if v is not None})

    def log(self, text: str, level: str = "info", refs: Optional[List[Dict[str, Any]]] = None) -> None:
        params: Dict[str, Any] = {"runId": self.run_id, "text": text, "level": level}
        if refs:
            params["refs"] = refs
        self._notify("run.log", params)

    def heartbeat(self) -> None:
        self._notify("run.heartbeat", {"runId": self.run_id})

    def get_config_string(self, key: str, fallback: str = "") -> str:
        value = self.config.get(key)
        return value if isinstance(value, str) else fallback

    def get_config_int(self, key: str, fallback: int) -> int:
        value = self.config.get(key)
        return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else fallback

    def get_config_bool(self, key: str, fallback: bool = False) -> bool:
        value = self.config.get(key)
        return value if isinstance(value, bool) else fallback

    def read_cursor_utc(self, cursor_property: str, lookback_days: int) -> _dt.datetime:
        fallback = _dt.datetime.now(_dt.timezone.utc) - _dt.timedelta(days=max(1, min(3650, lookback_days)))
        raw = self.state.read().get(cursor_property)
        if isinstance(raw, str):
            try:
                parsed = _dt.datetime.fromisoformat(raw.replace("Z", "+00:00"))
                return parsed if parsed.tzinfo else parsed.replace(tzinfo=_dt.timezone.utc)
            except ValueError:
                return fallback
        return fallback
