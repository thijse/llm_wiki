"""Data types shared with the TypeScript (src/plugin-sdk/index.ts) and C# (LlmWiki.PluginSdk) SDKs.

Type names match the other SDKs exactly. Field names use Python snake_case and are sent to the
host in camelCase, so ``relative_path`` here is ``relativePath`` on the wire.
"""

from __future__ import annotations

import dataclasses
import re
from dataclasses import dataclass
from typing import Any, Dict, List, Optional


class PluginConfigurationError(Exception):
    """Raised when the user must finish setup first; reported as needsAttention instead of a failure."""


def _camel(name: str) -> str:
    head, *rest = name.split("_")
    return head + "".join(part[:1].upper() + part[1:] for part in rest)


def _snake(name: str) -> str:
    return re.sub(r"(?<!^)([A-Z])", r"_\1", name).lower()


def to_wire(value: Any) -> Any:
    """Turns SDK dataclasses into camelCase JSON objects; plain dicts and values pass through."""
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        out: Dict[str, Any] = {}
        for f in dataclasses.fields(value):
            item = getattr(value, f.name)
            if item is not None:
                out[_camel(f.name)] = to_wire(item)
        return out
    if isinstance(value, (list, tuple)):
        return [to_wire(item) for item in value]
    return value


def from_wire(cls: Any, raw: Any) -> Any:
    """Builds an SDK dataclass from a camelCase host reply, ignoring unknown keys."""
    if not isinstance(raw, dict):
        raise ValueError(f"Expected an object for {cls.__name__}, got {type(raw).__name__}")
    names = {f.name for f in dataclasses.fields(cls)}
    return cls(**{_snake(k): v for k, v in raw.items() if _snake(k) in names})


@dataclass
class PluginHealthStatus:
    healthy: bool
    reason: Optional[str] = None


@dataclass
class PluginRecentChange:
    """A recent change to a page by another author. Don't undo it without new evidence."""

    time: str
    author: str
    action: str
    reason: Optional[str] = None
    activity: Optional[str] = None


@dataclass
class PluginPageRead:
    path: str
    content: str
    version: str
    recent_changes: List[PluginRecentChange] = dataclasses.field(default_factory=list)


@dataclass
class PluginIndexEntry:
    path: str
    title: str
    description: Optional[str] = None
    priority: int = 0


@dataclass
class PluginMediaWriteResult:
    path: str
    written: bool
    unchanged: bool = False
    dry_run: bool = False


@dataclass
class PluginModelResult:
    text: str
    role: str
    provider: str
    model: str


@dataclass
class PluginChange:
    path: str
    reason: str
    action: str = "write"
    mode: Optional[str] = None
    section: Optional[str] = None
    content: Optional[str] = None
    base_version: Optional[str] = None
    evidence: Optional[List[str]] = None


@dataclass
class PluginChangeReceipt:
    path: str
    outcome: str
    review_id: Optional[str] = None
    note: Optional[str] = None


@dataclass
class PluginSourceRecord:
    id: str
    title: str
    content: str
    date: Optional[str] = None
    relative_path: Optional[str] = None
    data_class: Optional[str] = None
    tags: Optional[List[str]] = None
    people: Optional[List[str]] = None
    projects: Optional[List[str]] = None


@dataclass
class PluginSourceBatchRequest:
    records: List[PluginSourceRecord]
    checkpoint: Optional[str] = None
    listing_mode: str = "cursor"
    complete_listing: bool = False
    deleted_ids: Optional[List[str]] = None
    confirm_large_delete: bool = False
    # In a full listing: ids that still exist but were not submitted (left out by triage); never deleted.
    present_ids: Optional[List[str]] = None


@dataclass
class PluginSourceReceipt:
    id: str
    path: str
    status: str
    reason: Optional[str] = None


@dataclass
class PluginSourceBatchResult:
    receipts: List[PluginSourceReceipt]
    checkpoint: Optional[str] = None
    deleted_paths: Optional[List[str]] = None
    held_deletions: Optional[List[str]] = None
    warnings: Optional[List[str]] = None

    @classmethod
    def from_wire(cls, raw: Any) -> "PluginSourceBatchResult":
        data = raw if isinstance(raw, dict) else {}
        receipts = [from_wire(PluginSourceReceipt, r) for r in data.get("receipts") or [] if isinstance(r, dict)]
        return cls(
            receipts=receipts,
            checkpoint=data.get("checkpoint"),
            deleted_paths=data.get("deletedPaths"),
            held_deletions=data.get("heldDeletions"),
            warnings=data.get("warnings"),
        )


@dataclass
class PluginTriageCandidate:
    id: str
    title: str
    content: str
    triage_text: Optional[str] = None
    date: Optional[str] = None
    relative_path: Optional[str] = None
    data_class: Optional[str] = None
    tags: Optional[List[str]] = None
    people: Optional[List[str]] = None
    projects: Optional[List[str]] = None
    headers: Optional[Dict[str, str]] = None
    recipient_count: Optional[int] = None
    message_count: Optional[int] = None
    attachment_count: Optional[int] = None
    attachment_names: Optional[List[str]] = None
    group: Optional[str] = None
    facts: Optional[List[str]] = None
    digest_line: Optional[str] = None


@dataclass
class PluginTriageVerdict:
    scope: str
    value: str
    by: str
    knowledge: Optional[str] = None
    reason: Optional[str] = None
    category: Optional[str] = None
    mass_mail: Optional[bool] = None
    doubt: Optional[bool] = None
    people: Optional[List[str]] = None
    # The model's view of each attachment: {"name", "keep", "gist"}.
    attachment_notes: Optional[List[Dict[str, Any]]] = None


@dataclass
class PluginTriageRequest:
    """Options for ctx.sources.triage: prompt_id names one of the plugin's prompts, mode is "value" or
    "scope-only", on_model_failure is "keep" or "leave-out"."""

    candidates: List[PluginTriageCandidate]
    use_ai: bool = False
    prompt_id: Optional[str] = None
    instructions: Optional[str] = None
    mode: Optional[str] = None
    role: Optional[str] = None
    on_model_failure: Optional[str] = None


@dataclass
class PluginTriageDecision:
    id: str
    action: str
    redacted_content: str
    verdict: PluginTriageVerdict
    in_short_block: Optional[str] = None

    @classmethod
    def from_wire(cls, raw: Any) -> "PluginTriageDecision":
        data = dict(raw) if isinstance(raw, dict) else {}
        data["verdict"] = from_wire(PluginTriageVerdict, data.get("verdict") or {"scope": "", "value": "", "by": ""})
        return from_wire(cls, data)


@dataclass
class PluginStagingItem:
    id: str
    data: Any
    message_count: Optional[int] = None
    attachment_count: Optional[int] = None
    latest_iso: Optional[str] = None


@dataclass
class PluginAttachmentResult:
    name: str
    keep: bool
    kind: str
    summary: Optional[str] = None
    reason: Optional[str] = None


@dataclass
class PluginManagedFile:
    id: str
    path: str
    exists: bool
    text: str
    data: Any


@dataclass
class PluginCommandOutput:
    summary: Optional[str] = None
    stats: Optional[Dict[str, float]] = None
    needs_attention: Optional[str] = None


@dataclass
class PluginFolderEntry:
    path: str
    include_subdirs: bool


@dataclass
class CommonConnectorConfig:
    data_class: str
    lookback_days: int
    confirm_large_delete: bool
    use_ai_triage: bool
    model_role: str
    source_folder: str
