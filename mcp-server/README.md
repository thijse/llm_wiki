# LLM Wiki MCP Server

This package exposes the running LLM Wiki desktop app as a Model Context Protocol server.

It does **not** scan project folders directly and does **not** copy the app's search or graph logic. Every tool calls the local desktop API at `http://127.0.0.1:19828/api/v1`, so MCP clients use the same project registry, file permissions, search backend, graph backend, and Source Watch rules as the app.

## Requirements

- Node.js 20+
- LLM Wiki desktop app running
- "Enable local HTTP API" in Settings, under API + MCP
- "Enable MCP access" in Settings, under API + MCP
- Either:
  - "Allow access without a token" in Settings, under API + MCP, or
  - `LLM_WIKI_API_TOKEN` set to the configured API token

Optional:

- `LLM_WIKI_API_BASE_URL` to override the default API base URL.

## Build

```bash
cd mcp-server
npm install
npm run build
```

## Run

```bash
LLM_WIKI_API_TOKEN=your-token node dist/src/index.js
```

Example MCP client config:

```json
{
  "mcpServers": {
    "llm-wiki": {
      "command": "node",
      "args": ["/absolute/path/to/llm_wiki/mcp-server/dist/src/index.js"],
      "env": {
        "LLM_WIKI_API_TOKEN": "your-token"
      }
    }
  }
}
```

When API unauthenticated mode is enabled, omit `LLM_WIKI_API_TOKEN`. If MCP access is disabled in Settings, `llm_wiki_status` still works for diagnosis but other tools return an explicit disabled error.

## Tools

- `llm_wiki_status`: health and current project summary.
- `llm_wiki_projects`: known projects and active project.
- `llm_wiki_set_project`: pin the MCP process session to a project. Once pinned, other project tools reject attempts to access a different project.
- `llm_wiki_files`: list project files. `project_id` can be a project UUID, a project filesystem path, or `current`.
- `llm_wiki_read_file`: read an allowed text file such as `wiki/index.md`. For wiki pages it also shows the page version and the recent changes other authors made, with their reasons. Don't undo those changes without new evidence.
- `llm_wiki_reviews`: list Review tab items. Defaults to unresolved items and supports `status`, `type`, and `limit` filters.
- `llm_wiki_search`: search a project using selectable retrieval methods (`hybrid`, `exact`, `bm25`, `fuzzy`, `phonetic`, or `vector`) with optional `types`, `folders`, `date_from`, and `date_to` filters.
- `llm_wiki_chat`: ask the backend Agent chat endpoint and receive answer text, references, usage, and tool events. `mode: deep` broadens backend evidence collection; full Deep Research workflows still live in the desktop app.
- `llm_wiki_graph`: query the app's knowledge graph endpoint.
- `llm_wiki_rescan_sources`: trigger a Source Watch rescan using the user's configured rules.
- `llm_wiki_embed_page`: create or replace the vector index for one Markdown page under `wiki/`.
- `llm_wiki_write_page`: create or explicitly overwrite one Markdown page under `wiki/` through the write gate with persistence verification. Pass `reason` (shown in the page history), `base_version` (from `llm_wiki_read_file`, so a page someone changed in the meantime is not overwritten) and `client`.
- `llm_wiki_page_links`: the pages one page links to, the pages that link to it, and links to pages that do not exist.
- `llm_wiki_page_changes`: who changed a page, when and why, newest first. Read this before editing so you don't undo someone else's recent work.
- `llm_wiki_readiness`: whether pages are written, linked and searchable yet.
- `llm_wiki_submit_changes`: change pages through the write gate, or propose a change or open a discussion for the Review tab. Every change needs a reason. Pass `client` (a short name of your tool); the app records the change as `api:<client>`.
- `llm_wiki_submit_sources` / `llm_wiki_source_status`: add or update source documents in `raw/sources/` and follow them through ingest. Each `client` keeps its own source ids and checkpoint.
- `llm_wiki_runs`: recent runs with status and log.
- `llm_wiki_run_librarians` / `llm_wiki_run_plugin`: start the built-in librarians or an installed plugin and wait for the result.
- `llm_wiki_submit_sources`, `llm_wiki_run_librarians` and `llm_wiki_run_plugin` accept an optional `idempotency_key`. When you retry a call (for example after a timeout) with the same key, the app returns the first result instead of doing the work twice. Keys are kept for a day.
- `llm_wiki_resolve_reviews` / `llm_wiki_dismiss_review`: resolve or dismiss Review tab items.
- `llm_wiki_apply_proposal`: apply the page change stored in a proposal item. It is refused if the page changed since the proposal was made.
- `llm_wiki_ingest_status`: ingest queue counts, paused state, and up to 100 unfinished tasks (the rest are counted).
- `llm_wiki_ingest_pause` / `llm_wiki_ingest_resume`: pause or resume ingest. Pausing aborts the running task, which goes back to pending; the pause does not survive an app restart.
- `llm_wiki_ingest_retry_failed`: move all failed ingest tasks back to pending.

When the background worker is active, ingest queue tools talk directly to the worker. When the worker is turned off, they work only for the project currently open in the desktop app.

## Security model

The MCP server inherits the desktop API's security model:

- It only talks to `127.0.0.1` by default.
- It uses the same API token, or the same "without a token" setting, as the API + MCP page in Settings.
- File reads go through the API path allow-list. Internal app state files are not exposed.
- Review data is exposed only through the dedicated Review endpoint/tool, which defaults to unresolved items rather than opening internal state files directly.
- Search and graph tools operate on projects known to the app; use `project_id: "current"` for the active project.
- For multi-project use, call `llm_wiki_set_project` once. The resolved project ID remains fixed for the lifetime of the MCP subprocess even if the desktop UI switches projects, and every project-tool response includes an `activeProject` marker.

Do not pass API tokens via command-line arguments. Prefer environment variables so they do not appear in shell history.
