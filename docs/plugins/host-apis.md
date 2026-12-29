# Host JSON-RPC APIs and Capabilities

LLM Wiki communicates with plugin child processes using newline-delimited JSON-RPC 2.0 messages over standard input (host to plugin) and standard output (plugin to host). Never write non-JSON text to standard output; write diagnostic logs to standard error or send them through `run.log`.

## Lifecycle messages (host to plugin)

1. `initialize` (request): Sent right after the process starts. Params include `protocolVersion` (`1`), `runId`, `pluginId`, `projectPath`, `capabilities`, and `mode` (`"run"`, `"health"`, or `"evaluate"`). Reply with `{ "protocolVersion": 1, "ready": true }`.
2. `health.check` (request, when `mode` is `"health"`): Params include `projectPath`. Reply with `{ "healthy": true }` or `{ "healthy": false, "reason": "..." }`.
3. `events.evaluate` (request, when `mode` is `"evaluate"`): Params include `projectPath`, `events`, `paths`, and `state`. Reply with `{ "action": "run" | "defer" | "ignore", ... }`.
4. `run.start` (request, when `mode` is `"run"`): Params include `runId`, `command`, `dryRun`, `projectPath`, `configuration` (merged global and project settings), `prompts` (rendered prompt strings), `credentials` (secrets from the OS vault), `input` (optional data from `events.evaluate` or test harness), and `trigger` (why the run started, for example `"manual"`, `"preview"` or an event label). Reply with `{ "accepted": true }`.
5. `run.cancel` (notification): Sent when the user stops the run. Cancel ongoing work promptly and finish with `run.finish`.
6. `shutdown` (notification): Sent when the host is closing the process. Exit cleanly with code `0`.

## Run status notifications and completion (plugin to host)

During `run.start`, send notifications to keep the Activity screen up to date, and finish with a single `run.finish` request:

- `run.progress` (notification): `{ message, completed, total, stats }`. Updates the step text, progress bar, and counters.
- `run.log` (notification): `{ text, level, refs }` where `level` is `"info"`, `"warn"`, or `"error"`, and `refs` is an optional array of `{ kind: "page" | "source", path, label }`.
- `run.heartbeat` (notification): `{}` to signal that a long-running job is still alive.
- `run.finish` (request): `{ summary, stats, needsAttention, error }`.
  - Use `summary` and `stats` (numeric counters) for a normal run.
  - Set `needsAttention` (and omit `error`) when the plugin cannot run yet because the user needs to configure a folder, sign in, or open an app. This shows helpful guidance on the Activity card instead of a crash error.
  - Set `error` only for unexpected failures.

## Host service methods (plugin to host)

Every host service request requires the matching permission string in `capabilities` inside `plugin.json`. If a capability is missing, the host rejects the call with an error.

### Reading and searching the wiki

- `wiki.list` (capability: `"wiki.read"` or `"wiki.list"`): Returns `{ paths }` listing relative Markdown paths under `wiki/`.
- `wiki.read` (capability: `"wiki.read"`): Takes `{ path }` (allowed under `wiki/`, `raw/`, `purpose.md`, or `schema.md`). Returns `{ path, content, version, recentChanges }`. Save `version` and pass it back as `baseVersion` when updating an existing page. `recentChanges` lists other authors' changes to the page in the last 30 days (`{ time, author, action, reason, activity }`); don't undo them without new evidence.
- `wiki.search` (capability: `"wiki.search"`): Takes `{ query, topK, includeContent, method, types, folders, dateFrom, dateTo }`. Supported `method` values are `"hybrid"`, `"exact"`, `"bm25"`, `"fuzzy"`, `"phonetic"`, and `"vector"`.
- `wiki.graph` (capability: `"wiki.graph"` or `"wiki.read"`): Takes `{ path }` and returns graph connections for that wiki page.
- `wiki.readiness` (capability: `"wiki.readiness"` or `"wiki.read"`): Takes `{ paths }` and returns readiness metadata for those pages.

### Writing media files

- `wiki.writeMedia` (capability: `"wiki.writeMedia"`, `"wiki.write"`, or `"changes.submit"`): Takes `{ path, base64 }`. The path must sit inside `wiki/media/` (for example `wiki/media/people/sara-lind.jpg`) and use an allowed image extension (`.jpg`, `.jpeg`, `.png`, `.webp`, `.gif`, `.svg`). Maximum size is 14,000,000 base64 characters. Returns `{ path, written, unchanged, dryRun }`.

### Calling AI models

- `models.generate` (capability: `"models.generate"`): Takes `{ role, systemPrompt, userPrompt, dataClass, maxTokens }`.
  - `role`: `"light"`, `"medium"`, `"heavy"`, or `"vision"`.
  - `dataClass`: `"public"`, `"internal"`, or `"restricted"` (controls which configured models are allowed to see the data).
  - Returns `{ text, role, provider, model }`.
- `models.describeImage` (capability: `"models.generate"`): Takes `{ imageBase64, mimeType, prompt, dataClass, maxTokens }` and routes the image to the configured `"vision"` role profile. Returns `{ text, role, provider, model }`.

### Submitting wiki page changes

- `changes.submit` (capability: `"changes.submit"`, or `"changes.propose"` to restrict the plugin to proposals only): Takes `{ changes, defaultMode }`.
  - Each item in `changes` has `{ path, action, mode, section, content, baseVersion, reason, evidence }`.
  - `action` is `"write"` or `"delete"`.
  - `mode` is `"apply"` (writes directly if safe), `"propose"` (sends to the Review queue), or `"discussion"` (opens a review discussion). If the plugin only declares `"changes.propose"`, `"apply"` is automatically downgraded to `"propose"`.
  - `reason` is required and must be a non-empty explanation of why the change is made.
  - `baseVersion` should match the `version` returned by `wiki.read` so stale writes are rejected if the page changed in the meantime.

### Listing pages in `index.md` and `overview.md`

- `index.register` (capability: `"index.register"`): Takes `{ entries }`, where each entry is `{ path, title, description, priority }`. The call replaces all entries this plugin registered before; send an empty list to remove them. Returns `{ pagesWritten }`.
  - Plugins never write `index.md` or `overview.md` themselves. The worker keeps the entries in `.llm-wiki/index-entries.json` and writes them into two marked sections of `index.md`, so ingest keeps them.
  - Entries with `priority` 50 or more (at most 15 in total) are listed right under the heading of `index.md` and `overview.md`, where ingest always sees them. The rest go further down in `index.md`.
  - `path` must be a page under `wiki/`. Entries whose page does not exist are kept but not shown until the page exists. At most 50 entries per plugin.

### Submitting external sources

- `sources.submit` (capability: `"sources.submit"`): Takes `{ records, checkpoint, listingMode, completeListing, deletedIds, confirmLargeDelete }`.
  - Each record has `{ id, title, content, date, relativePath, dataClass, tags, people, projects }`.
  - `listingMode` is `"cursor"` (incremental sync of new items since a checkpoint) or `"full"` (complete snapshot of all current items).
  - Returns `{ receipts, checkpoint, deletedPaths, heldDeletions, warnings }`.
- `sources.status` (capability: `"sources.status"`): Takes `{ pathOrId }` and returns `{ path, accepted, queueStatus, processed, searchable }`.
- `sources.triage` (capability: `"sources.triage"` or `"sources.submit"`): Takes `{ candidates, useAi }`. Runs deterministic sensitive-text redaction, bulk/noise pre-filtering, growth-aware triage caching (`.llm-wiki/triage-cache.json`), user-precedent lookup, and optional Stage 1/2 AI classification, escalating uncertain items to `.llm-wiki/triage-inbox.json`. Returns `{ decisions }` where each decision includes `id`, `action` (`"high"`, `"low"`, `"skip"`, or `"inbox"`), `redactedContent`, `inShortBlock`, and `verdict`.
  - Only `"high"` items should become sources of their own. The app already adds each `"low"` item as one line to a weekly digest (`raw/sources/digests/<plugin-id>/`), so the plugin should not submit it again.
  - To help the rules and the model, send what you know: `headers` (for example `List-Unsubscribe`), `recipientCount`, `messageCount`, `attachmentCount`, `attachmentNames`, and `triageText` when only part of the item says what it is about (for an AI chat, the questions you asked).

### Staging cache and attachment preprocessing

- `staging.read` (capability: `"staging.read"` or `"state.read"`): Takes `{ id }` and returns `{ item }` from `.llm-wiki/staging/<plugin-id>/` (or `null` when not cached yet).
- `staging.write` (capability: `"staging.write"` or `"state.write"`): Takes `{ id, messageCount, attachmentCount, latestIso, data }` and caches the raw item for re-rendering without re-fetching from external apps.
- `staging.list` (capability: `"staging.read"` or `"state.read"`): Returns `{ items }` listing all cached staging records for this plugin and project.
- `attachments.process` (capability: `"attachments.process"` or `"sources.submit"`): Takes `{ name, mimeType, base64, textContent, sizeBytes, dataClass }`. Blocks sensitive HR/salary filenames, turns Word, Excel, PowerPoint and PDF files into text with the app's own document reader, cleans CSV `NaN` cells, strips HTML markup, and describes non-decorative images using the `"vision"` role (cached under `.llm-wiki/staging/attachments/`). Returns `{ name, keep, kind, summary, reason }`.

A connector that fetches only new items since its last run must not rebuild a file from those new items alone. A source file is replaced as a whole, so the earlier part of a thread or week would disappear. Keep every fetched item in the staging cache, and when a file needs rewriting, build it from all cached items that belong in it. The Outlook mail, Outlook meetings, Teams chats and Azure DevOps examples show how. They also offer a `re-render` command that rebuilds all files from the cache without contacting the outside service.

### Managed JSON files (comment-persistent)

- `files.read` (capability: `"files.read"` or `"state.read"`): Takes `{ id }` matching an entry in `managedFiles`. Returns `{ id, path, scope, exists, text, defaultText, data }`, where `data` is parsed with comment-tolerant JSON (`//` and `/* ... */` comments and trailing commas allowed). When the file does not exist on disk yet, `exists` is `false` and `data` / `text` hold `defaultContent` formatted with `defaultHeader`.
- `files.write` (capability: `"files.write"` or `"state.write"`): Takes `{ id, data }` (or `{ id, text }`). Serializes `data` while preserving the file's leading `//` comment header, top-level property comments, per-item `"id"` comments, and footer comments. Skipped during `dryRun` runs.

### Plugin state storage

- `state.read` (capability: `"state.read"`): Returns `{ state }`, the JSON object previously saved for this plugin and project.
- `state.write` (capability: `"state.write"` or `"state.checkpoint"`): Takes `{ state }` and persists it under `%APPDATA%\com.llmwiki.app\plugins\state\`. Skipped during `dryRun` runs.
