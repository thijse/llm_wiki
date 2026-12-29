"""Slug, hash, and owned-section helpers matching the TypeScript and C# SDKs.

Verified against src/plugin-sdk/shared-sdk-cases.json.
"""

from __future__ import annotations

import hashlib
import re
from typing import Optional, Tuple

_MARKER_COMMENT_RE = re.compile(r"<!--\s*([^>]+?)\s*-->")


def slugify(value: str) -> str:
    dashed = re.sub(r"[^a-z0-9]+", "-", (value or "").lower()).strip("-")
    return dashed[:48].rstrip("-") or "item"


def content_version_hex(content: str) -> str:
    return hashlib.sha256((content or "").encode("utf-8")).hexdigest()[:32]


def _block(plugin_id: str, section_name: str, section_body: str) -> Tuple[str, str, str]:
    start = f"<!-- {plugin_id}:{section_name}:start -->"
    end = f"<!-- {plugin_id}:{section_name}:end -->"
    return start, end, f"{start}\n{(section_body or '').strip()}\n{end}"


def upsert_owned_section(
    existing_content: Optional[str],
    plugin_id: str,
    section_name: str,
    section_body: str,
    new_page_frontmatter_and_heading: Optional[str] = None,
) -> str:
    start, end, block = _block(plugin_id, section_name, section_body)
    if not existing_content:
        header = (new_page_frontmatter_and_heading or "").strip()
        return f"{header}\n\n{block}\n" if header else f"{block}\n"

    start_idx = existing_content.find(start)
    end_idx = existing_content.find(end)
    if start_idx != -1 and end_idx > start_idx:
        return existing_content[:start_idx] + block + existing_content[end_idx + len(end):]
    trimmed = existing_content.rstrip()
    return f"{trimmed}\n\n{block}\n" if trimmed else f"{block}\n"


def upsert_header_owned_section(
    existing_content: Optional[str],
    plugin_id: str,
    section_name: str,
    section_body: str,
    new_page_frontmatter_and_heading: Optional[str] = None,
) -> str:
    """Places the owned block right beneath the first ``#`` heading (or after frontmatter)."""
    start, end, block = _block(plugin_id, section_name, section_body)
    if not existing_content:
        header = (new_page_frontmatter_and_heading or "").strip()
        return f"{header}\n\n{block}\n" if header else f"{block}\n"

    normalized = existing_content.replace("\r\n", "\n")
    start_idx = normalized.find(start)
    end_idx = normalized.find(end)
    if start_idx != -1 and end_idx > start_idx:
        normalized = normalized[:start_idx] + normalized[end_idx + len(end):]
        normalized = re.sub(r"\n{3,}", "\n\n", normalized).rstrip() + "\n"

    fm_end = 0
    if normalized.startswith("---\n"):
        close_idx = normalized.find("\n---\n", 4)
        if close_idx != -1:
            fm_end = close_idx + 5
    h1 = re.search(r"^#\s+[^\n]+", normalized[fm_end:], re.MULTILINE)
    split_at = fm_end + h1.end() if h1 else fm_end
    prefix = normalized[:split_at].rstrip("\n")
    suffix = normalized[split_at:].lstrip("\n")
    if not prefix:
        return f"{block}\n\n{suffix}" if suffix else f"{block}\n"
    return f"{prefix}\n\n{block}\n\n{suffix}" if suffix else f"{prefix}\n\n{block}\n"


def _is_owned_edge(inner: str) -> bool:
    trimmed = inner.strip()
    if re.fullmatch(r"llm-wiki:recent-(?:start|end)", trimmed, re.IGNORECASE):
        return True
    return re.fullmatch(r"[^:\s]+:[^:\s]+:(?:start|end)", trimmed, re.IGNORECASE) is not None


def strip_owned_section_markers(content: str) -> str:
    """Removes owned-section and lock markers copied from a source, so a source cannot claim a section."""

    def replace(match: "re.Match[str]") -> str:
        inner = match.group(1).strip()
        if re.fullmatch(r"llm-wiki:(?:embedded-images|no-agents)", inner, re.IGNORECASE):
            return ""
        return "" if _is_owned_edge(inner) else match.group(0)

    return _MARKER_COMMENT_RE.sub(replace, content or "")
