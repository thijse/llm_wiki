"""Comment-tolerant and comment-keeping JSON (JSONC) reader and writer.

A line-for-line port of src/lib/commented-json.ts, so user-edited rule files such as
.llm-wiki/people-rules.json keep their ``//`` notes when a Python plugin updates them.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Tuple, Union

CommentLines = Union[str, Iterable[str], None]


@dataclass
class ExtractedJsonComments:
    header: str = ""
    property_comments: Dict[str, str] = field(default_factory=dict)
    item_comments_by_id: Dict[str, str] = field(default_factory=dict)
    footer: str = ""


def _strip_bom(text: str) -> str:
    return text[1:] if text.startswith("\ufeff") else text


def strip_json_comments(raw_text: str) -> str:
    """Blanks out comments and trailing commas outside strings, keeping line breaks in place."""
    text = _strip_bom(raw_text)
    n = len(text)
    out = list(text)
    in_string = False
    i = 0
    while i < n:
        ch = text[i]
        if in_string:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] != "\n":
                out[i] = "\r" if text[i] == "\r" else " "
                i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            out[i] = out[i + 1] = " "
            i += 2
            while i < n:
                if text[i] == "*" and i + 1 < n and text[i + 1] == "/":
                    out[i] = out[i + 1] = " "
                    i += 2
                    break
                if text[i] not in "\r\n":
                    out[i] = " "
                i += 1
            continue
        i += 1

    in_string = False
    i = 0
    while i < n:
        ch = out[i]
        if in_string:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
        elif ch == ",":
            j = i + 1
            while j < n and out[j] in " \t\r\n":
                j += 1
            if j < n and out[j] in "}]":
                out[i] = " "
        i += 1
    return "".join(out)


def parse_commented_json(raw_text: str) -> Any:
    return json.loads(strip_json_comments(raw_text))


def format_comment_block(lines_or_text: CommentLines) -> str:
    if not lines_or_text:
        return ""
    if isinstance(lines_or_text, str):
        raw_lines = lines_or_text.replace("\r\n", "\n").split("\n")
    else:
        raw_lines = [part for line in lines_or_text for part in line.replace("\r\n", "\n").split("\n")]
    while raw_lines and not raw_lines[0].strip():
        raw_lines.pop(0)
    while raw_lines and not raw_lines[-1].strip():
        raw_lines.pop()
    out = []
    for line in raw_lines:
        trimmed_end = line.rstrip()
        trimmed = trimmed_end.lstrip()
        if trimmed.startswith(("//", "/*", "*")):
            out.append(trimmed_end)
        else:
            out.append("//" if trimmed == "" else f"// {trimmed}")
    return "\n".join(out)


def _dedent_comment_block(lines: List[str]) -> str:
    cleaned = [line.rstrip() for line in lines]
    indents = [len(line) - len(line.lstrip(" \t")) for line in cleaned if line.strip()]
    min_indent = min(indents) if indents else 0
    if min_indent <= 0:
        return "\n".join(cleaned)
    return "\n".join("" if not line.strip() else line[min_indent:] for line in cleaned)


def _is_standalone_at(text: str, pos: int) -> bool:
    k = pos - 1
    while k >= 0 and text[k] in " \t":
        k -= 1
    return k < 0 or text[k] == "\n"


def _read_json_string_token(text: str, start: int) -> Tuple[str, int]:
    i = start + 1
    n = len(text)
    while i < n:
        if text[i] == "\\":
            i += 2
            continue
        if text[i] == '"':
            literal = text[start:i + 1]
            try:
                value = json.loads(literal)
                return (value if isinstance(value, str) else literal[1:-1]), i + 1
            except ValueError:
                return literal[1:-1], i + 1
        i += 1
    return text[start + 1:], n


def extract_json_comments(raw_text: Optional[str]) -> ExtractedJsonComments:
    if not raw_text or not raw_text.strip():
        return ExtractedJsonComments()
    text = _strip_bom(raw_text).replace("\r\n", "\n")
    n = len(text)
    stack: List[Dict[str, Any]] = []
    seen_root = False
    root_closed = False
    header_lines: List[str] = []
    pending: List[str] = []
    footer_lines: List[str] = []
    property_comments: Dict[str, str] = {}
    item_comments: Dict[str, str] = {}

    i = 0
    while i < n:
        ch = text[i]
        if ch in " \t\n":
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] in "/*":
            standalone = _is_standalone_at(text, i)
            start = i
            if text[i + 1] == "/":
                i += 2
                while i < n and text[i] != "\n":
                    i += 1
            else:
                i += 2
                while i < n and not (text[i] == "*" and i + 1 < n and text[i + 1] == "/"):
                    i += 1
                if i < n:
                    i += 2
            line_start = start
            while line_start > 0 and text[line_start - 1] in " \t":
                line_start -= 1
            comment = text[line_start if standalone else start:i]
            if not seen_root:
                header_lines.append(comment)
            elif root_closed:
                footer_lines.append(comment)
            elif standalone:
                pending.append(comment)
            continue

        seen_root = True
        top = stack[-1] if stack else None
        if ch == "{":
            item_comment = _dedent_comment_block(pending) if top and top["kind"] == "[" and pending else None
            pending = []
            stack.append({"kind": "{", "expecting_key": True, "item_comment": item_comment, "id": None})
            i += 1
        elif ch == "[":
            pending = []
            stack.append({"kind": "["})
            i += 1
        elif ch in "}]":
            pending = []
            closed = stack.pop() if stack else None
            if closed and closed["kind"] == "{" and closed.get("item_comment") and closed.get("id"):
                item_comments.setdefault(closed["id"], closed["item_comment"])
            if not stack:
                root_closed = True
            i += 1
        elif ch == ",":
            pending = []
            if top and top["kind"] == "{":
                top["expecting_key"] = True
            i += 1
        elif ch == ":":
            pending = []
            i += 1
        elif ch == '"':
            value, i = _read_json_string_token(text, i)
            if top and top["kind"] == "{" and top["expecting_key"]:
                top["expecting_key"] = False
                if len(stack) == 1 and pending:
                    property_comments[value] = _dedent_comment_block(pending)
                pending = []
                if value == "id" and top.get("item_comment") and top.get("id") is None:
                    k = i
                    while k < n and text[k] in " \t\n":
                        k += 1
                    if k < n and text[k] == ":":
                        k += 1
                        while k < n and text[k] in " \t\n":
                            k += 1
                        if k < n and text[k] == '"':
                            id_value, _ = _read_json_string_token(text, k)
                            if id_value:
                                top["id"] = id_value
                continue
            pending = []
        else:
            pending = []
            while i < n and text[i] not in " \t\n,}]:":
                i += 1

    return ExtractedJsonComments(
        header=_dedent_comment_block(header_lines) if header_lines else "",
        property_comments=property_comments,
        item_comments_by_id=item_comments,
        footer=_dedent_comment_block(footer_lines) if footer_lines else "",
    )


def _indent_multiline(block: str, indent: str) -> List[str]:
    return [f"{indent}//" if not line.strip() else f"{indent}{line}" for line in block.split("\n")]


def stringify_commented_json(
    value: Any,
    default_header: CommentLines = None,
    existing_text: Optional[str] = None,
    property_comments: Optional[Dict[str, CommentLines]] = None,
) -> str:
    """Writes 2-space indented JSON while keeping the header, property, item ``"id"``, and footer comments."""
    existing = extract_json_comments(existing_text)
    header = existing.header or format_comment_block(default_header)
    merged: Dict[str, str] = {}
    for key, raw in (property_comments or {}).items():
        formatted = format_comment_block(raw)
        if formatted:
            merged[key] = formatted
    merged.update({k: v for k, v in existing.property_comments.items() if v})

    lines = json.dumps(value, indent=2, ensure_ascii=False).split("\n")
    out: List[str] = []
    for idx, line in enumerate(lines):
        if merged:
            prop = re.match(r'^  ("(?:\\.|[^"\\])*"):\s', line)
            if prop:
                comment = merged.get(json.loads(prop.group(1)))
                if comment:
                    out.extend(_indent_multiline(comment, "  "))
        if existing.item_comments_by_id:
            open_obj = re.match(r"^( {2,})\{$", line)
            if open_obj:
                obj_indent = open_obj.group(1)
                field_indent = obj_indent + "  "
                found_id = None
                for inner in lines[idx + 1:]:
                    if inner in (f"{obj_indent}}}", f"{obj_indent}}},"):
                        break
                    if inner.startswith(field_indent) and not inner.startswith(field_indent + "  "):
                        id_match = re.match(rf'^{field_indent}"id":\s*("(?:\\.|[^"\\])*")', inner)
                        if id_match:
                            found_id = json.loads(id_match.group(1))
                            break
                if found_id and found_id in existing.item_comments_by_id:
                    out.extend(_indent_multiline(existing.item_comments_by_id[found_id], obj_indent))
        out.append(line)

    parts = [header] if header else []
    parts.append("\n".join(out))
    if existing.footer:
        parts.append(existing.footer)
    return "\n".join(parts) + "\n"


def ensure_comment_header_on_raw_json(raw_text: str, default_header: CommentLines = None) -> Tuple[Any, str]:
    """Checks user-edited JSONC and adds the default header when it has none, keeping the user's formatting."""
    parsed = parse_commented_json(raw_text)
    normalized = _strip_bom(raw_text).replace("\r\n", "\n").rstrip()
    header = format_comment_block(default_header)
    if not extract_json_comments(normalized).header and header:
        return parsed, f"{header}\n{normalized.lstrip()}\n"
    return parsed, f"{normalized}\n"
