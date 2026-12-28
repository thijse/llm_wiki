"""Runs Python SDK text helpers on cases from stdin and prints the results as JSON.

src/plugin-sdk/sdk-parity.test.ts compares this output with the TypeScript functions of the same name.
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from llm_wiki_plugin_sdk import (  # noqa: E402
    ensure_comment_header_on_raw_json,
    extract_json_comments,
    format_comment_block,
    slugify,
    strip_json_comments,
    stringify_commented_json,
    strip_owned_section_markers,
    upsert_header_owned_section,
    upsert_owned_section,
)


def run(case: dict) -> object:
    fn, args = case["fn"], case["args"]
    if fn == "stripJsonComments":
        return strip_json_comments(*args)
    if fn == "extractJsonComments":
        found = extract_json_comments(*args)
        return {
            "header": found.header,
            "propertyComments": found.property_comments,
            "itemCommentsById": found.item_comments_by_id,
            "footer": found.footer,
        }
    if fn == "stringifyCommentedJson":
        value, options = args
        return stringify_commented_json(
            value,
            default_header=options.get("defaultHeader"),
            existing_text=options.get("existingText"),
            property_comments=options.get("propertyComments"),
        )
    if fn == "formatCommentBlock":
        return format_comment_block(*args)
    if fn == "ensureCommentHeaderOnRawJson":
        parsed, text = ensure_comment_header_on_raw_json(*args)
        return {"parsed": parsed, "formattedText": text}
    if fn == "slugify":
        return slugify(*args)
    if fn == "upsertOwnedSection":
        return upsert_owned_section(*args)
    if fn == "upsertHeaderOwnedSection":
        return upsert_header_owned_section(*args)
    if fn == "stripOwnedSectionMarkers":
        return strip_owned_section_markers(*args)
    raise ValueError(f"Unknown probe function {fn}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    cases = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    json.dump([run(c) for c in cases], sys.stdout, ensure_ascii=False)
