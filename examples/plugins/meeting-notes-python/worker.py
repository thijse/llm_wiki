#!/usr/bin/env python3
"""Meeting Notes Importer: an LLM Wiki connector built with the Python plugin SDK.

It reads note files from the configured folders, imports each one as a source, and keeps an owned
section on wiki/lists/meeting-notes.md up to date. The same plugin in TypeScript would call the same
SDK functions under their camelCase names (readConfiguredFolders, submitConnectorBatch, ...).
"""

from __future__ import annotations

import os
import re
from typing import Any, Dict, List, Optional

from llm_wiki_plugin_sdk import (
    PluginChange,
    PluginCommandOutput,
    PluginConfigurationError,
    PluginHealthStatus,
    PluginRunContext,
    PluginSourceRecord,
    define_plugin,
    read_common_connector_config,
    require_configured_folders,
    slugify,
    split_csv_list,
    start_plugin_worker,
    submit_connector_batch,
    upsert_owned_section,
)

PLUGIN_ID = "meeting-notes-importer"
INDEX_PAGE = "wiki/lists/meeting-notes.md"
INDEX_HEADER = '---\ntype: index\ntitle: "Meeting Notes"\ntags: [list, meetings]\n---\n\n# Meeting Notes'
DATE_RE = re.compile(r"\b(\d{4}-\d{2}-\d{2})\b")
ATTENDEES_RE = re.compile(r"^\s*(?:attendees|participants)\s*:\s*(.+)$", re.IGNORECASE | re.MULTILINE)


def list_note_files(folder: str, include_subdirs: bool, extensions: List[str]) -> List[str]:
    found: List[str] = []
    for root, dirs, files in os.walk(folder):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".")) if include_subdirs else []
        for name in sorted(files):
            if not name.startswith(".") and os.path.splitext(name)[1].lower() in extensions:
                found.append(os.path.join(root, name))
    return found


def read_rules(ctx: PluginRunContext) -> Dict[str, Any]:
    data = ctx.files.read("meeting-rules").data
    return data if isinstance(data, dict) else {}


def note_record(path: str, folder: str, data_class: str, rules: Dict[str, Any]) -> Optional[PluginSourceRecord]:
    rel = os.path.relpath(path, folder).replace("\\", "/")
    stem = os.path.splitext(os.path.basename(rel))[0]
    title = re.sub(r"[-_]+", " ", DATE_RE.sub("", stem)).strip() or stem
    lowered = title.lower()
    if any(isinstance(w, str) and w.lower() in lowered for w in rules.get("skipTitleWords") or []):
        return None

    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        content = handle.read()
    date_match = DATE_RE.search(stem)
    attendees = ATTENDEES_RE.search(content)
    people = [p.strip() for p in re.split(r"[,;]", attendees.group(1)) if p.strip()] if attendees else []
    tags = ["meeting"]
    for rule in rules.get("tagRules") or []:
        if isinstance(rule, dict) and str(rule.get("word", "")).lower() in lowered and rule.get("tag"):
            tags.append(str(rule["tag"]))

    folder_slug = slugify(os.path.basename(os.path.normpath(folder)))
    return PluginSourceRecord(
        id=f"meeting-note:{folder_slug}:{rel.lower()}",
        title=title,
        content=content,
        date=date_match.group(1) if date_match else None,
        relative_path=f"meeting-notes/{folder_slug}/{os.path.splitext(rel)[0]}.md",
        data_class=data_class,
        tags=tags,
        people=people or None,
    )


def update_index_page(ctx: PluginRunContext, records: List[PluginSourceRecord]) -> int:
    lines = [f"- {r.date or 'undated'}: {r.title}" for r in sorted(records, key=lambda r: (r.date or "", r.title), reverse=True)]
    body = "\n".join(lines) if lines else "_No meeting notes imported yet._"
    existing = None
    base_version = None
    try:
        page = ctx.wiki.read(INDEX_PAGE)
        existing, base_version = page.content or None, page.version
    except RuntimeError:
        pass  # The index page does not exist yet; upsert_owned_section creates it.
    updated = upsert_owned_section(existing, PLUGIN_ID, "index", body, INDEX_HEADER)
    if updated == existing:
        return 0
    ctx.changes.submit([
        PluginChange(
            path=INDEX_PAGE,
            reason=f"Updated meeting notes index ({len(records)} notes)",
            content=updated,
            base_version=base_version if existing else None,
        )
    ])
    return 1


def import_meeting_notes(ctx: PluginRunContext) -> PluginCommandOutput:
    folders = require_configured_folders(ctx, "Meeting Notes Importer", ["noteFolders"])
    missing = [f.path for f in folders if not os.path.isdir(f.path)]
    if missing:
        raise PluginConfigurationError(f'The folder "{missing[0]}" does not exist. Check Meeting Notes Importer settings.')

    common = read_common_connector_config(ctx)
    extensions = [e if e.startswith(".") else f".{e}" for e in (x.lower() for x in split_csv_list(ctx.config.get("extensions"), ".md, .txt"))]
    rules = read_rules(ctx)

    files = [(path, folder.path) for folder in folders for path in list_note_files(folder.path, folder.include_subdirs, extensions)]
    records: List[PluginSourceRecord] = []
    skipped = 0
    for index, (path, folder) in enumerate(files, start=1):
        if ctx.signal.is_set():
            return PluginCommandOutput(summary="Stopped")
        ctx.progress(f"Reading note {index} of {len(files)}", index, len(files))
        record = note_record(path, folder, common.data_class, rules)
        if record is None:
            skipped += 1
        else:
            records.append(record)

    output = submit_connector_batch(
        ctx,
        records,
        checkpoint=f"count:{len(records)}",
        listing_mode="full",
        complete_listing=True,
        confirm_large_delete=common.confirm_large_delete,
        item_label="note",
        extra_stats={"skipped": skipped},
        next_state={"notesImported": len(records)},
    )
    if not ctx.dry_run:
        output.stats = {**(output.stats or {}), "pagesChanged": update_index_page(ctx, records)}
    return output


def health_check(project_path: str) -> PluginHealthStatus:
    return PluginHealthStatus(healthy=True)


if __name__ == "__main__":
    start_plugin_worker(
        define_plugin(
            commands={"run": import_meeting_notes, "preview": import_meeting_notes},
            health_check=health_check,
        )
    )
