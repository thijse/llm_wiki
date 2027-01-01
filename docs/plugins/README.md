# Building Plugins for LLM Wiki

LLM Wiki can run external plugins in separate background processes. A plugin can act as an importer (bringing in emails, chats, notes, or code from another tool), a librarian (organizing, linking, or summarizing existing wiki pages), or a tool (providing a focused utility or custom screen).

Plugins talk to LLM Wiki over standard input and standard output using newline-delimited JSON-RPC 2.0 (each line is one JSON message). Because the connection uses plain text lines, you can write a plugin in TypeScript, JavaScript, C#, Python, or any language that can read and write standard streams.

Users manage plugins in Settings, Activity, **Manage plugins**. The Installed tab lists every plugin with its type and where it came from, and switches it on or off for the whole app and for the open project. A switched-off plugin keeps its settings but does not run and is left out of the activity list. Plugins that come with the app can only be switched off; plugins a user added can also be removed. The Add a plugin tab copies a plugin folder into the app's plugin store, and **Reload plugin folders** reads every plugin folder again after you changed one on disk.

## Guides in this folder

- [Manifest and hooks](manifest-and-hooks.md): `plugin.json` structure, runtime types, commands, health checks, resource locks, and event subscriptions.
- [Host APIs](host-apis.md): Every JSON-RPC method the host offers to plugins, what capabilities each method requires, and how progress, logs, and errors work.
- [SDKs and base libraries](sdks-and-libraries.md): Built-in TypeScript (`src/plugin-sdk`), C# (`LlmWiki.PluginSdk`), and Python (`llm_wiki_plugin_sdk`) libraries, shared connector helpers, and how plugins are built and packaged.
- [Architecture and robustness rules](architecture-and-robustness.md): Persistence boundaries, write-gate safety, owned sections, cursor sync, cancellation, reconnection strategies, and automated testing.
- [Settings UI, tooltips, and publishing tags](settings-ui-and-tags.md): How to build settings forms, write plain-language hover tooltips, add sandboxed HTML panels, and publish tags, people, and projects.

## Package folder layout

Every plugin lives in its own folder with a `plugin.json` file at the root:

```text
my-plugin/
  plugin.json
  worker.mjs                 # or bin/MyPlugin.exe, or worker.py
  schemas/
    config.json              # settings form schema
    config-ui.json           # optional grouping for settings fields
  prompts/
    triage.md                # optional editable AI prompt templates
  ui/
    panel.html               # optional custom HTML panel
  schema-addendum.md         # optional notes added to the project schema prompt
```

## Where plugin data is stored

LLM Wiki keeps plugin configuration separate from your wiki content:

- **Plugin settings and runtime state** are stored in the application's local data directory (on Windows, `%APPDATA%\com.llmwiki.app\plugins\settings\` for your saved settings and `%APPDATA%\com.llmwiki.app\plugins\state\` for sync cursors and checkpoints).
- **Secrets** (any field with `"format": "secret"`) are stored in the operating system's credential vault (Windows Credential Manager on Windows) and are never written to plain JSON files or wiki pages.
- **Per-project importer hashes** are stored in `<wiki>/.llm-wiki/importers/<plugin-id>.json` so unchanged source records are skipped without re-importing.
- **Actual wiki data** (imported source Markdown files, wiki pages, and downloaded photos) is always saved inside your wiki folder under `raw/sources/`, `wiki/`, and `wiki/media/`.

## Quick start

Look at the working examples in `examples/plugins/` before starting a new plugin:

- `examples/plugins/tag-index-node` and `semantic-linker-node`: Node.js librarians that index tags and propose cross-links.
- `examples/plugins/overview-builder-node`: A Node.js librarian that keeps overview pages in `wiki/overviews/` up to date (a table computed from frontmatter, an optional AI summary), refreshes them only when their pages change, and lists them in `index.md` with `index.register`.
- `examples/plugins/folder-importer-node`, `documents-importer-node`, `git-repo-importer-node`, `ai-chats-importer-node`, and `azure-devops-node`: Node.js importers for local folders, versioned documents, Git repositories, AI chat exports, and Azure DevOps work items.
- `examples/plugins/teams-people-node` and `examples/plugins/teams-chats-node`: Node.js Microsoft Teams connectors that share helpers from `examples/plugins/shared/`.
- `examples/plugins/triage-template-node`: a template for a new connector. It shows the optional triage step: rules in a file the user can edit, the AI filter with the plugin's own prompt, and an AI rewrite of kept items.
- `examples/plugins/outlook-mail-csharp`, `outlook-meetings-csharp`, and `outlook-people-csharp`: C# Classic Outlook COM connectors using `plugins-dotnet/LlmWiki.PluginSdk`.
- `examples/plugins/meeting-notes-python`: A Python connector built with the Python SDK in `plugins-python/`.
- `examples/plugins/reading-stats-python`: A standalone Python plugin with no SDK, speaking the protocol directly.
