# Architecture and Robustness Rules

Follow these rules so plugins behave safely, recover cleanly from interruptions, and work reliably on user machines.

## Architecture and persistence rules

1. **Never write directly to wiki files on disk.** Always go through `sources.submit`, `changes.submit`, or `wiki.writeMedia`. The host enforces path allowlists, write-gate version checks, human edit protection, and ingest queueing.
2. **Keep plugin state in `state.write` and secrets in credentials.** Store sync cursors, checkpoints, and counters with `state.write` (saved under `%APPDATA%\com.llmwiki.app\plugins\state\`). Never store API keys or tokens in `state.write`, `config.json` defaults, or wiki files; declare them with `"format": "secret"` in `schemas/config.json` and read them from `ctx.credentials`.
3. **Never write logs to standard output.** Standard output is reserved exclusively for JSON-RPC 2.0 lines. Send debug diagnostics to standard error or use `run.log`.
4. **Respect dry runs (`ctx.dryRun`).** When `ctx.dryRun` is `true`, do not mutate external systems or expect `state.write` or `sources.submit` to persist changes. Return a clear preview summary and counts instead.
5. **Respect `<!-- llm-wiki:no-agents -->` and `protected_from`.** The host blocks writes to protected pages, and librarians should skip reading or proposing edits for pages marked `no-agents` to avoid wasted model calls.
6. **Expose dependent JSON rule or config files via `managedFiles` with persistent comments.** Whenever a plugin depends on an auxiliary `.json` file (such as `.llm-wiki/people-rules.json`), declare it in `managedFiles` in `plugin.json` with a clear, plain-English `defaultHeader` and `help` tooltip, and always read and write it with `parseCommentedJson` / `stringifyCommentedJson` (`CommentedJson` in C#) or `ctx.files.read` / `ctx.files.write`. Never use bare `JSON.parse` + `JSON.stringify` on user-editable `.json` files, because bare `JSON.parse` fails on `//` comments and bare `JSON.stringify` wipes out the explanatory header and user notes.

## Owned sections

When a plugin adds a managed block to an existing wiki page (such as a person's directory card or a `Related Connections` list), wrap it in owned-section markers:

```markdown
<!-- my-plugin:directory:start -->
...managed content...
<!-- my-plugin:directory:end -->
```

- Use `upsertHeaderOwnedSection` when the block belongs at the top of the page directly beneath the `# Title` heading (for example, profile cards and photos on `wiki/people/` pages).
- Use `upsertOwnedSection` when the block belongs at the bottom of the page (for example, `See also` links).
- Never overwrite content outside your own markers. If a user edits inside your owned markers in the LLM Wiki editor, the host records that human edit and stops automatic tools from overwriting it.
- Don't undo another author's recent change. The write gate compares each owned section and each frontmatter field with its history. When your write would put one of them back the way it was before another author just changed it, or a section keeps switching between two versions within a week, the write is held and becomes a discussion item in Review. Other text on the page may change at the same time; that does not hide the undo. Ingest merges are not held this way: ingest gets the list of recent changes instead.

## Source sync safety (cursor vs full listing)

When calling `sources.submit`:

- **Use stable IDs.** A source record's `id` maps deterministically to its file path under `raw/sources/`. Re-submitting the same `id` with identical content is skipped at zero disk and AI cost.
- **Cursor mode (`listingMode: "cursor"`):** Use this for growing feeds like email, chats, and meetings. Save the newest timestamp or cursor in `state.write` only after `sources.submit` succeeds.
- **Rebuild whole files from the cache.** A cursor run sees only new items, but a source file is replaced as a whole. When a new message belongs in an existing thread or week file, build that file from all cached items that belong in it (`staging.list`), not from the new items alone, or the earlier part disappears. Offer a `re-render` command that rebuilds every file from the cache without contacting the outside service.
- **Full-listing mode (`listingMode: "full"`):** Use this when scanning a finite folder or list where deleted items should also be removed from the wiki. Pass `completeListing: true` only when the full scan finished without errors or cancellation. If more than 10% of items (and at least 5 items) would be deleted at once, the host holds deletions until the user enables `confirmLargeDelete`.

## Filtering what a connector imports (triage)

A connector that imports many small items should filter them in this order, so the cheap and visible steps come first:

1. **Rules without a model.** Keep them in a `managedFiles` rules file with sensible defaults, so the user can add a pattern without a new plugin version. Leave out known noise, clean the text (quoted history, footers, invisible characters), and collect facts for the model.
2. **The host's triage** (`sources.triage`) with the plugin's own editable prompt and a short `triageText`. Send only what says what the item is about; the host also hides secrets before any model sees the text.
3. **An optional AI rewrite** of the kept items, with a second prompt. Keep the original text below the rewrite, and keep the item unchanged when the model call fails.

The AI steps stay off until the user turns them on, and the connector must work without a model. Verdicts the user makes in Review, Triage are never overwritten. See [Triage in a connector](host-apis.md#triage-in-a-connector) and the `triage-template-node` example.

## Robustness, cancellation, and reconnection

1. **Check cancellation frequently.** Check `ctx.signal.aborted` (TypeScript) or `cancellationToken.IsCancellationRequested` (C#) inside loops before starting expensive network, COM, or model calls. Stop cleanly when cancelled.
2. **Send heartbeats during long steps.** Call `ctx.heartbeat()` or `ctx.progress(...)` during slow scans or batched AI calls so the host and user know the plugin is still active.
3. **Surface setup issues with `needsAttention`, not crashes.** Throw `PluginConfigurationError` (TypeScript) or `PluginConfigurationException` (C#) when a required folder is missing, an app like Classic Outlook is not running, or an MCP sign-in is incomplete. This shows clear instructions to the user without marking the plugin as broken.
4. **Reconnection and retry strategies for external tools.**
   - **Desktop COM automation (for example Classic Outlook):** COM calls can fail transiently when Outlook is busy or restarting (`RPC_E_CALL_REJECTED` or `RPC_E_SERVERCALL_RETRYLATER`). Retry transient COM errors with a short backoff, re-acquire the Outlook session if the connection drops, and release COM references cleanly when done. Declare `"resources": ["outlook-com"]` in `plugin.json` so multiple Outlook connectors never race against each other.
   - **Child MCP servers (for example `msteams-mcp`):** Spawn with `windowsHide: true`, attach `error` and `exit` handlers so pending RPC promises reject instead of hanging forever, enforce timeouts on `initialize` and tool calls, restrict callable tools to a read-only allowlist, and terminate the child process in a `finally` block.
   - **Windows Job Objects:** The host assigns spawned plugin processes to a Windows Job Object so any child helpers spawned by a plugin are cleaned up automatically if the plugin crashes or is stopped.
5. **Handle `dryRun` and empty results gracefully.** Returning `{ summary: "Up to date; no new items" }` with zero records is normal and should succeed cleanly.
6. **Plan for interruptions.** When the app or the background worker stops in the middle of a run, the run shows as "interrupted". If the command is marked `"resumable": true` in `plugin.json`, LLM Wiki starts it once more when the project opens, with `ctx.trigger` set to `"resume"`. Save progress with `ctx.state` as you go, so the second start continues instead of starting over (see [manifest-and-hooks.md](manifest-and-hooks.md)).
7. **Starting the same work twice.** A program that starts a run through the local API or MCP can send a repeat-safe key (the `Idempotency-Key` header, or `idempotency_key` in MCP). A retry with the same key within a day gets the first result back instead of a second run.

## Testing requirements

Every plugin should have automated tests covering both normal runs and failure or setup states:

- **TypeScript plugins:** Use `PluginRegistry` + `PluginRunner` in Vitest (see `src/worker/multi-connectors.test.ts` and `src/worker/example-plugins-parity.test.ts`). Test unconfigured setup (`needsAttention`), dry runs, incremental checkpoints, and real or fake MCP/API inputs.
- **C# plugins:** Use `FakePluginHost` from `plugins-dotnet/LlmWiki.PluginSdk/FakePluginHost.cs` and add cases to `plugins-dotnet/LlmWiki.PluginTests/Program.cs` (`pwsh -File scripts/build-dotnet-plugins.ps1`).
- **Shared helper parity:** Any change to frontmatter, owned-section, or commented-JSON helpers in either SDK must keep `src/plugin-sdk/shared-sdk-cases.json` passing in both `npm run test:mocks` and `pwsh -File scripts/build-dotnet-plugins.ps1`.
- **Never use real personal or company data in tests.** Always use synthetic names, domains (`example.org`, `example.com`), and temporary directories.
