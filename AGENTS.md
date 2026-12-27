# Coding agent guidance
- Read GOVERNANCE.md and CONTRIBUTING.md. Respect upstream license and attribution.
- Keep changes small, scoped and testable. Inspect existing implementations before introducing new abstractions or dependencies.
- Maintain local-first behavior, source provenance and Obsidian compatibility; do not silently migrate or delete user data.
- Respect boundaries between the React/TypeScript UI (src), Rust/Tauri core (src-tauri), MCP server (mcp-server) and browser extension (extension).
- Preserve public interfaces and persisted formats unless a migration is explicitly justified and tested. Keep local HTTP/MCP contracts in sync.
- Surface meaningful errors, preserve cancellation and progress, and avoid logging secrets or private source contents.
- Test mock-based behavior without network/model credentials; do not modify CI or policy to hide failures.
- Do not approve your own PR, grant reviewer privileges directly, bypass branch protection or ask a reviewer bot to approve on your behalf.
