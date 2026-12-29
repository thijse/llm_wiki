---
description: 'Use when changing the MCP server'
applyTo: 'mcp-server/**'
---

# MCP server

- Every tool calls the local HTTP API (`src-tauri/src/api_server.rs`). The server never reads or writes project folders itself. If a tool needs something new, add an API route first.
- Tools that write must return the page version and recent changes when they read, and must send the version the edit is based on when they write.
- Tests: `npm --prefix mcp-server test`. Type check: `npm --prefix mcp-server run typecheck`.
- Update `mcp-server/README.md` when you add or change a tool.
