#!/usr/bin/env python3
"""Example LLM Wiki plugin in Python 3 standard library, speaking raw JSON-RPC 2.0 without an SDK."""

import json
import re
import sys
import threading
import time

TARGET_PAGE = "wiki/lists/reading-stats.md"
START_MARKER = "<!-- reading-stats:summary:start -->"
END_MARKER = "<!-- reading-stats:summary:end -->"

write_lock = threading.Lock()
pending_lock = threading.Lock()
pending_replies: dict[str, tuple[threading.Event, dict]] = {}
cancelled = threading.Event()
next_req_id = 1


def send_json(message: dict) -> None:
    line = json.dumps(message, separators=(",", ":"))
    with write_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def notify(method: str, params: dict) -> None:
    send_json({"jsonrpc": "2.0", "method": method, "params": params})


def call_host(method: str, params: dict) -> dict:
    global next_req_id
    if cancelled.is_set():
        raise InterruptedError("Run cancelled")
    with pending_lock:
        req_id = f"plugin:{next_req_id}"
        next_req_id += 1
        event = threading.Event()
        holder: dict = {}
        pending_replies[req_id] = (event, holder)
    send_json({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
    while not event.wait(timeout=0.1):
        if cancelled.is_set():
            raise InterruptedError("Run cancelled")
    if "error" in holder:
        raise RuntimeError(holder["error"].get("message", "Host RPC error"))
    return holder.get("result") or {}


def strip_frontmatter(text: str) -> tuple[str | None, str]:
    title = None
    body = text
    m = re.match(r"^---\r?\n([\s\S]*?)\r?\n---\r?\n?", text)
    if m:
        fm = m.group(1)
        body = text[m.end():]
        tm = re.search(r'^title:\s*["\']?(.+?)["\']?\s*$', fm, re.MULTILINE)
        if tm:
            title = tm.group(1).strip()
    return title, body


def upsert_owned_section(existing: str | None, section_body: str) -> str:
    block = f"{START_MARKER}\n{section_body.strip()}\n{END_MARKER}"
    if not existing:
        header = (
            "---\n"
            "type: index\n"
            'title: "Reading Time & Word Stats"\n'
            "tags: [list, stats]\n"
            "---\n\n"
            "# Reading Time & Word Stats"
        )
        return f"{header}\n\n{block}\n"
    s_idx = existing.find(START_MARKER)
    e_idx = existing.find(END_MARKER)
    if s_idx != -1 and e_idx > s_idx:
        return existing[:s_idx] + block + existing[e_idx + len(END_MARKER):]
    return existing.rstrip() + f"\n\n{block}\n"


def run_worker(params: dict) -> None:
    run_id = params.get("runId", "run")
    config = params.get("configuration") or {}
    inp = params.get("input") or {}
    wpm = max(50, int(config.get("wordsPerMinute", 200)))
    top_n = max(1, int(config.get("topLongestCount", 10)))
    delay_ms = int(inp.get("simulateDelayMs", 0))

    try:
        listed = call_host("wiki.list", {})
        all_paths = [
            p for p in (listed.get("paths") or [])
            if p.lower() != TARGET_PAGE and not p.lower().startswith("wiki/lists/")
        ]

        entries: list[tuple[int, str, str]] = []
        total_words = 0

        for idx, rel in enumerate(all_paths, start=1):
            if cancelled.is_set():
                return
            if delay_ms > 0:
                time.sleep(delay_ms / 1000.0)
                if cancelled.is_set():
                    return
            notify("run.progress", {
                "runId": run_id,
                "message": f"Counting words ({idx} of {len(all_paths)})",
                "completed": idx,
                "total": len(all_paths),
            })
            page = call_host("wiki.read", {"path": rel})
            content = page.get("content", "")
            title, body = strip_frontmatter(content)
            rel_no_ext = re.sub(r"\.md$", "", re.sub(r"^wiki/", "", rel, flags=re.IGNORECASE), flags=re.IGNORECASE)
            display_title = title or rel_no_ext.split("/")[-1]
            words = len(re.findall(r"\S+", body))
            total_words += words
            entries.append((words, rel_no_ext, display_title))

        entries.sort(key=lambda item: (-item[0], item[2]))
        minutes = max(1, round(total_words / wpm)) if total_words > 0 else 0

        lines = [
            f"- Pages counted: **{len(entries)}**",
            f"- Total words: **{total_words}**",
            f"- Estimated reading time ({wpm} words/min): **{minutes} min**",
            "",
            f"## Longest pages (top {min(top_n, len(entries))})",
            "",
        ]
        for words, rel_no_ext, display_title in entries[:top_n]:
            page_min = max(1, round(words / wpm)) if words > 0 else 0
            lines.append(f"- [[{rel_no_ext}|{display_title}]] — {words} words (~{page_min} min)")

        existing_content = None
        base_version = None
        try:
            existing_page = call_host("wiki.read", {"path": TARGET_PAGE})
            existing_content = existing_page.get("content")
            base_version = existing_page.get("version")
        except Exception:
            existing_content = None

        next_content = upsert_owned_section(existing_content, "\n".join(lines))
        if next_content != existing_content:
            change: dict = {
                "path": TARGET_PAGE,
                "action": "write",
                "content": next_content,
                "reason": f"Updated reading stats ({len(entries)} pages, {total_words} words)",
            }
            if base_version:
                change["baseVersion"] = base_version
            call_host("changes.submit", {"changes": [change]})

        call_host("state.write", {
            "state": {"pagesCounted": len(entries), "totalWords": total_words}
        })
        call_host("run.finish", {
            "summary": f"Counted {total_words} words across {len(entries)} page(s)",
            "stats": {"pages": len(entries), "words": total_words, "minutes": minutes},
        })
    except InterruptedError:
        return
    except Exception as exc:
        sys.stderr.write(f"[reading-stats] failed: {exc}\n")
        sys.stderr.flush()
        sys.exit(1)


def handle_message(msg: dict) -> None:
    if "id" in msg and "method" not in msg:
        req_id = str(msg["id"])
        with pending_lock:
            waiter = pending_replies.pop(req_id, None)
        if waiter:
            event, holder = waiter
            holder.update(msg)
            event.set()
        return

    method = msg.get("method")
    msg_id = msg.get("id")
    params = msg.get("params") or {}

    if method == "initialize":
        proto = params.get("protocolVersion")
        if proto != 1:
            send_json({
                "jsonrpc": "2.0",
                "id": msg_id,
                "error": {"code": -32600, "message": f"Unsupported protocolVersion {proto}"},
            })
            return
        send_json({"jsonrpc": "2.0", "id": msg_id, "result": {"protocolVersion": 1, "ready": True}})
    elif method == "health.check":
        send_json({"jsonrpc": "2.0", "id": msg_id, "result": {"healthy": True}})
    elif method == "run.start":
        send_json({"jsonrpc": "2.0", "id": msg_id, "result": {"accepted": True}})
        threading.Thread(target=run_worker, args=(params,), daemon=True).start()
    elif method == "run.cancel":
        cancelled.set()
    elif method == "shutdown":
        sys.exit(0)
    elif msg_id is not None:
        send_json({
            "jsonrpc": "2.0",
            "id": msg_id,
            "error": {"code": -32601, "message": f"Unknown method {method}"},
        })


def main() -> None:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        handle_message(msg)


if __name__ == "__main__":
    main()
