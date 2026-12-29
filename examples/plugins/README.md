# Plugins and librarians

LLM Wiki can run external plugins in separate background processes. A plugin can import sources from another tool (a connector) or tidy and cross-link existing wiki pages (a librarian). Plugins talk to the background worker over standard input and output using JSON-RPC 2.0, so you can write them in TypeScript, JavaScript, Python, C#, or any language that reads and writes lines of JSON.

## Included examples

The `examples/plugins/` folder contains working plugins you can install directly from the app:

- `tag-index-node` builds a tag directory page in Node.js and uses a customizable prompt for a short summary.
- `reading-stats-python` counts words and reading times across the wiki using plain Python with no SDK.
- `meeting-notes-python` imports meeting notes from local folders and keeps a meeting index page, built with the Python SDK.
- `semantic-linker-node` finds related pages through hybrid search, asks a small model to confirm each link, and writes an owned `See also` block.
- `folder-importer-node` imports files from a local folder into `raw/sources/` and includes a custom HTML preview panel.
- `documents-importer-node` imports local documents (text, Word, PowerPoint, Excel and PDF) with authorship tiers and version-family grouping.
- `git-repo-importer-node` summarizes commits and repository structure across configured Git folders.
- `ai-chats-importer-node` imports exported AI chat transcripts into dated `raw/sources/` files.
- `azure-devops-node` imports Azure DevOps Features and child Stories/Tasks, records state changes over time, and builds an open-work snapshot.
- `teams-people-node` and `teams-chats-node` sync Microsoft Teams contacts, chats, channels, and meeting chats via `msteams-mcp` or offline exports.
- `outlook-mail-csharp`, `outlook-meetings-csharp`, and `outlook-people-csharp` connect to a running Classic Outlook desktop app on Windows over COM.

To build the Node.js and C# examples locally:

```powershell
node scripts/build-example-plugins.mjs
pwsh -File scripts/build-dotnet-plugins.ps1
```

## How a plugin package is structured

A plugin lives in its own folder with a `plugin.json` manifest at the root:

```text
my-plugin/
  plugin.json
  worker.mjs
  schemas/
    config.json
  prompts/
    summarize.md
  ui/
    panel.html
```

Key fields in `plugin.json`:

- `id`, `name`, `version`, and `description` identify the plugin on the Activity page and in Settings.
- `kinds` declares whether the plugin acts as an `"importer"`, a `"librarian"`, or a `"tool"`.
- `runtime` tells LLM Wiki how to start the process (`"node"`, `"python"`, `"uv"`, or `"process"`).
- `capabilities` lists what the plugin is allowed to ask the host to do, such as reading pages, writing pages, submitting sources, or calling a configured language model.
- `configuration` points to a JSON Schema file. LLM Wiki builds a settings form from that schema automatically.
- `subscriptions` lets the plugin run on a timer or after wiki events, with built-in debounce and loop protection.
- `panels` points to optional HTML files rendered inside a sandboxed iframe when a custom screen is clearer than a plain form.

## Safety rules enforced by the host

Plugins never write directly to your wiki folder on disk. Instead, they send page updates and source batches to the host:

1. Every page write goes through the write gate. If a page changed since the plugin read it, the host rejects the stale write.
2. Sections wrapped in `<!-- owner:section:start -->` and `<!-- owner:section:end -->` belong to that owner. Another librarian or ingest run cannot overwrite them. If you edit an owned section yourself in the editor, LLM Wiki remembers your change and stops automatic tools from overwriting it.
3. Pages marked with `<!-- llm-wiki:no-agents -->` or `protected_from` in YAML frontmatter are skipped by automated writers.
4. Secret fields (`"format": "secret"` in the config schema) are stored in the operating system credential store (Windows Credential Manager on Windows) rather than in plain JSON files.
5. On Windows, plugin child processes run inside a Job Object so helper processes are cleaned up if the plugin stops or crashes.

## SDKs

- TypeScript and Node.js: import helpers from `src/plugin-sdk/index.ts` (`definePlugin`, `startPluginWorker`, frontmatter helpers, owned-section helpers, and `PluginRunner` + `PluginRegistry` for unit tests).
- C# (.NET 10): reference `plugins-dotnet/LlmWiki.PluginSdk` (`PluginWorkerHost`, `WikiTextHelpers`, `CommentedJson`, and `FakePluginHost`).
- Python 3.9 or newer: import `llm_wiki_plugin_sdk` from `plugins-python/` (`define_plugin`, `start_plugin_worker`, the same helpers in snake_case, and `FakePluginHost` for tests). The build script copies it next to each Python plugin's `worker.py`.

Shared test cases in `src/plugin-sdk/shared-sdk-cases.json` and `src/plugin-sdk/sdk-parity.test.ts` check that the three SDKs keep the same names and behavior.
