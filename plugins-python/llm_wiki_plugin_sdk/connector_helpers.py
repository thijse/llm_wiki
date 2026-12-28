"""Connector helpers matching the free functions of the same name in src/plugin-sdk/index.ts."""

from __future__ import annotations

import os
import re
from typing import Any, Callable, Dict, List, Optional, Sequence

from .plugin_models import (
    CommonConnectorConfig,
    PluginCommandOutput,
    PluginConfigurationError,
    PluginFolderEntry,
    PluginSourceBatchRequest,
    PluginSourceBatchResult,
    PluginSourceRecord,
)
from .plugin_run_context import PluginRunContext

_DEFAULT_SOURCE_FOLDER_KEYS = ("sourceFolder", "exportFolder", "reposRoot")
_DEFAULT_FOLDER_LIST_KEYS = ("folders", "reposFolders", "sourceFolders", "reposRoot", "exportFolder", "sourceFolder")
_DEFAULT_SKIP_DIRS = {"node_modules", "target", "dist", "build", "__pycache__"}


def read_common_connector_config(
    ctx: PluginRunContext,
    folder_keys: Sequence[str] = _DEFAULT_SOURCE_FOLDER_KEYS,
) -> CommonConnectorConfig:
    raw = ctx.config
    data_class = raw.get("dataClass") if raw.get("dataClass") in ("public", "restricted") else "internal"
    lookback = raw.get("lookbackDays")
    lookback_days = (
        max(1, min(3650, int(lookback)))
        if isinstance(lookback, (int, float)) and not isinstance(lookback, bool)
        else 30
    )
    model_role = raw.get("modelRole") if raw.get("modelRole") in ("medium", "heavy", "vision") else "light"
    source_folder = ""
    for key in folder_keys:
        candidate = raw.get(key)
        if isinstance(candidate, str) and candidate.strip():
            source_folder = candidate.strip()
            break
    return CommonConnectorConfig(
        data_class=data_class,
        lookback_days=lookback_days,
        confirm_large_delete=raw.get("confirmLargeDelete") is True,
        use_ai_triage=raw.get("useAiTriage") is True,
        model_role=model_role,
        source_folder=source_folder,
    )


def _folder_key(path: str) -> str:
    return re.sub(r"/+$", "", path.replace("\\", "/")).lower()


def _merge(out: List[PluginFolderEntry], seen: Dict[str, int], entry: PluginFolderEntry) -> None:
    key = _folder_key(entry.path)
    if key in seen:
        if entry.include_subdirs and not out[seen[key]].include_subdirs:
            out[seen[key]] = PluginFolderEntry(out[seen[key]].path, True)
        return
    seen[key] = len(out)
    out.append(entry)


def normalize_folder_entries(raw: Any) -> List[PluginFolderEntry]:
    out: List[PluginFolderEntry] = []
    seen: Dict[str, int] = {}
    items = [raw] if isinstance(raw, str) else raw if isinstance(raw, list) else []
    for item in items:
        if isinstance(item, str) and item.strip():
            _merge(out, seen, PluginFolderEntry(item.strip(), False))
        elif isinstance(item, dict) and isinstance(item.get("path"), str) and item["path"].strip():
            _merge(out, seen, PluginFolderEntry(item["path"].strip(), item.get("includeSubdirs") is True))
    return out


def read_configured_folders(
    ctx: PluginRunContext,
    folder_keys: Sequence[str] = _DEFAULT_FOLDER_LIST_KEYS,
) -> List[PluginFolderEntry]:
    out: List[PluginFolderEntry] = []
    seen: Dict[str, int] = {}
    for key in folder_keys:
        for entry in normalize_folder_entries(ctx.config.get(key)):
            _merge(out, seen, entry)
    return out


def require_configured_folders(
    ctx: PluginRunContext,
    plugin_display_name: str,
    folder_keys: Sequence[str] = _DEFAULT_FOLDER_LIST_KEYS,
) -> List[PluginFolderEntry]:
    folders = read_configured_folders(ctx, folder_keys)
    if not folders:
        raise PluginConfigurationError(f"Add at least one folder in Settings, Activity, {plugin_display_name} first.")
    return folders


def require_configured_folder(
    ctx: PluginRunContext,
    plugin_display_name: str,
    folder_keys: Sequence[str] = _DEFAULT_SOURCE_FOLDER_KEYS,
) -> str:
    folder = read_common_connector_config(ctx, folder_keys).source_folder
    if not folder:
        raise PluginConfigurationError(f"Choose a folder in Settings, Activity, {plugin_display_name} first.")
    return folder


def discover_folders_matching(
    folders: Sequence[PluginFolderEntry],
    predicate: Callable[[str], bool],
    max_depth: int = 8,
    stop_at_match: bool = True,
) -> List[str]:
    max_depth = max(1, max_depth)
    found: Dict[str, str] = {}

    def walk(directory: str, depth: int, recursive: bool) -> None:
        if predicate(directory):
            found.setdefault(os.path.normcase(os.path.abspath(directory)), directory)
            if stop_at_match:
                return
        if (not recursive and depth >= 1) or depth >= max_depth:
            return
        try:
            names = sorted(os.listdir(directory))
        except OSError:
            return
        for name in names:
            child = os.path.join(directory, name)
            if name.startswith(".") or name in _DEFAULT_SKIP_DIRS or not os.path.isdir(child):
                continue
            walk(child, depth + 1, recursive)

    for folder in folders:
        walk(folder.path, 0, folder.include_subdirs)
    return sorted(found.values(), key=str.lower)


def split_csv_list(value: Any, fallback: str = "") -> List[str]:
    text = value if isinstance(value, str) else fallback
    return [part.strip() for part in re.split(r"[,\n]", text) if part.strip()]


def parse_source_submit_counts(result: PluginSourceBatchResult) -> Dict[str, int]:
    return {
        "accepted": sum(1 for r in result.receipts if r.status in ("accepted", "waiting-for-project")),
        "unchanged": sum(1 for r in result.receipts if r.status == "unchanged"),
        "held": len(result.held_deletions or []),
    }


def submit_connector_batch(
    ctx: PluginRunContext,
    records: List[PluginSourceRecord],
    checkpoint: str,
    listing_mode: str = "cursor",
    complete_listing: bool = False,
    confirm_large_delete: bool = False,
    item_label: str = "item",
    total_source_items: Optional[int] = None,
    extra_stats: Optional[Dict[str, float]] = None,
    next_state: Optional[Dict[str, Any]] = None,
) -> PluginCommandOutput:
    item_count = total_source_items if total_source_items is not None else len(records)
    if ctx.dry_run:
        return PluginCommandOutput(
            summary=f"Preview: {item_count} {item_label}(s) grouped into {len(records)} source file(s)",
            stats={"itemsRead": item_count, "sourceFiles": len(records), **(extra_stats or {})},
        )

    counts = {"accepted": 0, "unchanged": 0, "held": 0}
    if records or complete_listing:
        result = ctx.sources.submit(
            PluginSourceBatchRequest(
                records=records,
                checkpoint=checkpoint,
                listing_mode=listing_mode,
                complete_listing=complete_listing,
                confirm_large_delete=confirm_large_delete,
            )
        )
        counts = parse_source_submit_counts(result)

    if next_state is not None:
        ctx.state.write(next_state)

    accepted, unchanged, held = counts["accepted"], counts["unchanged"], counts["held"]
    held_suffix = f", {held} deletion(s) held" if held > 0 else ""
    summary = (
        f"No new {item_label}s since last sync"
        if item_count == 0 and accepted == 0 and held == 0
        else f"Synced {item_count} {item_label}(s): {accepted} new or updated, {unchanged} unchanged{held_suffix}"
    )
    stats: Dict[str, float] = {
        "itemsRead": item_count,
        "accepted": accepted,
        "unchanged": unchanged,
        "held": held,
        "sourcesAccepted": accepted,
        "sourcesUnchanged": unchanged,
        **({"deletionsHeld": held} if held > 0 else {}),
        **(extra_stats or {}),
    }
    needs_attention = (
        f"Held back {held} deletion(s) because more than 10% of sources disappeared at once. "
        'Turn on "Confirm bulk deletions" in plugin settings to remove them.'
        if held > 0
        else None
    )
    return PluginCommandOutput(summary=summary, stats=stats, needs_attention=needs_attention)
