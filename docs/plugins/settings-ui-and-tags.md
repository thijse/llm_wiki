# Settings UI, Tooltips, and Publishing Tags

LLM Wiki builds a settings form automatically from your plugin's `schemas/config.json` and `plugin.json` configuration block. You can also add hover explanations, reusable connector presets, and a custom HTML panel.

## Settings schema (`schemas/config.json`)

Point `configuration.schema` in `plugin.json` to `schemas/config.json`. Supported field `type` values are `"string"`, `"number"`, `"integer"`, `"boolean"`, and `"array"`, plus `"enum"` for dropdowns and `minimum`/`maximum` for numbers.

Special `format` values change how a field renders or behaves:

- `"path"`: Adds a folder picker button next to the text box.
- `"folder-list"` (with `"type": "array"`): Renders an editable list of folders with a folder picker, manual path entry, delete buttons, and an **Also include repos in subdirs** checkbox (`{ path, includeSubdirs }`) per folder.
- `"secret"`: Renders a password input and stores the value in the OS credential vault instead of plain JSON settings.
- `"model-role"`: Lets the user pick `"light"`, `"medium"`, `"heavy"`, or `"vision"`.
- `"prompt"`, `"project"`, `"schedule"`: Specialized field formats.

### Reusable presets

Instead of repeating common connector settings in every schema, add `"presets"` under `configuration` in `plugin.json`:

- `"folder-source"`: Adds `sourceFolder` (folder picker).
- `"cursor-window"`: Adds `lookbackDays` (default `30` days).
- `"ai-triage"`: Adds `useAiTriage` (boolean) and `modelRole`.
- `"full-sync-safety"`: Adds `confirmLargeDelete` (boolean).
- `"connector-common"`: Adds `dataClass` (`"public"`, `"internal"`, or `"restricted"`).

Use `schemas/config-ui.json` (`{ "groups": [{ "title": "...", "fields": ["..."] }] }`) to organize fields into named sections.

## How to document settings and write hover tooltips

Every setting in `schemas/config.json` must include both `description` (short subtitle under the field) and `help` (the hover tooltip shown when the user points at the label or `?` icon).

Write every `description` and `help` string following these rules:

1. **Use plain, high-school English in full sentences.** Do not assume the reader knows how the code, JSON files, or internal folders work.
2. **Explain what the setting does, what changing it means, and what happens by default.** Tell the user clearly what happens if they leave the box empty or untouched.
3. **Be explicit about input folders versus saved wiki data.** If a field is an optional *offline input* folder (like `exportFolder` on Teams connectors), say in both the `title` and `help` text that it is only for offline exports, that you should leave it empty when reading live, and that your imported data is still saved inside your wiki folder while plugin state is saved in the app's `plugins` folder.
4. **Verify with tests.** `src/worker/multi-connectors.test.ts` checks that every setting on every bundled plugin has a non-empty `help` tooltip.

Example property in `schemas/config.json`:

```json
"exportFolder": {
  "type": "string",
  "format": "path",
  "title": "Offline export folder (optional)",
  "description": "Leave empty to read live from Microsoft Teams. Only set this if you saved an offline directory export on your PC.",
  "help": "This is only an input folder for offline exports (a folder containing people.json, profiles.json, or users.json and an optional photos subfolder). Leave this empty (the default) when reading live from Microsoft Teams. Either way, all imported data is saved inside your wiki folder (raw/sources/teams/ and wiki/media/people/), and plugin state is saved in the app's plugins folder.",
  "default": ""
}
```

## Custom HTML panels (`ui/panel.html`)

When a plugin needs an interactive preview or custom controls, declare `"panels": [{ "id": "preview", "title": "...", "entry": "ui/panel.html" }]` in `plugin.json`.

Panels run inside a sandboxed `<iframe>` with a strict Content Security Policy (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none';`) and communicate with the host over a dedicated `MessageChannel`.

Connect from your HTML script and call allowed bridge methods:

```js
const panel = await window.WikiPanel.connect();
const state = await panel.call("configuration.read");
await panel.call("configuration.patchDraft", { patch: { extensions: ".md, .txt" } });
await panel.call("configuration.save");
const preview = await panel.call("actions.invoke", { command: "preview" });
```

Available bridge methods: `configuration.read`, `configuration.patchDraft`, `configuration.save`, `actions.invoke`, `ui.getTheme`, and `navigation.openWikiPage` (accepts relative `wiki/...` paths). Secret fields are stripped from all panel reads and cannot be modified from an HTML panel.

## Editable JSON rule and config files (`managedFiles`)

If your plugin depends on a JSON rulebook or mapping file (for example `.llm-wiki/people-rules.json` used by `teams-people`, `outlook-people`, and the built-in People Name Resolver), users must be able to view and edit that file directly in the plugin panel without opening an external editor or guessing its schema:

1. Declare the file in `managedFiles` in `plugin.json` with `id`, `title`, `path`, `scope` (`"project"` for `.llm-wiki/*.json` or `"plugin"` for cross-project files), `description`, `help`, `defaultHeader`, and `defaultContent`.
2. Write `defaultHeader` in plain, everyday English explaining what the file controls, what each field means, an example entry, and what happens when left at its default (for example `[]`).
3. LLM Wiki automatically renders a collapsible **Data and rule files** editor inside the plugin's Settings panel with hover help, syntax validation (`parseCommentedJson`), **Reload**, **Restore default**, and **Save file**.
4. When the plugin proposes entries for such a file (for example suggested mail rules), put them in a second managed file with `suggestsFor` (see [manifest-and-hooks.md](manifest-and-hooks.md#managed-data-and-rule-files-managedfiles)). The user then accepts or dismisses them on the Review page instead of copying JSON by hand.
5. Both the UI editor and `files.write` / `stringifyCommentedJson` preserve `//` and `/* ... */` comments (the top explanatory header, property comments, per-rule `"id"` comments, and trailing comments) across programmatic updates.

## Publishing tags, people, projects, and data class

When connectors submit sources or librarians write wiki pages, consistent metadata lets search, people resolution, and index builders connect everything automatically:

- **In `sources.submit` records:**
  - `tags`: Array of lowercase tag strings (for example `["email", "thread"]` or `["teams", "chat"]`).
  - `people`: Array of participant names (for example `["Sara Lind", "Jan Jansen"]`). LLM Wiki uses this list during ingest and people resolution.
  - `projects`: Optional array of project or topic names.
  - `dataClass`: `"public"`, `"internal"`, or `"restricted"`. The host writes this as `data_class` in frontmatter so model routing respects data-class limits.
  - `date`: `YYYY-MM-DD` date string for timeline sorting and date-range search.
  - `relativePath`: Deterministic path inside `raw/sources/` (for example `"teams/2026-11/chat-with-sara-lind.md"`).
- **In `changes.submit` wiki pages:**
  - Include standard YAML frontmatter at the top of created pages (`type`, `title`, `tags`, `people`, `date`, `data_class`, and optional `connector` or `source_id`).
  - Librarians such as `tag-index` scan `tags` in wiki page frontmatter to build `wiki/lists/tags-index.md`, so keeping `tags` clean, lowercase, and free of housekeeping noise makes generated indexes much more useful.
