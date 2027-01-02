# Plugin Manifest and Hooks

Every plugin starts with a `plugin.json` file at the root of its folder. This file tells LLM Wiki how to start the plugin, what permissions it needs, what settings to show, and which wiki events should trigger it automatically.

## Required top-level fields

- `manifestVersion`: Must be `1`.
- `id`: Unique lowercase identifier matching `^[a-z0-9][a-z0-9._-]{0,63}$` (for example `"teams-chats"`).
- `name`: Display name shown in Settings and on the Activity page.
- `version`: Semantic version string (for example `"0.1.0"`).
- `protocolVersion`: Must be `1`.
- `kinds`: Array containing one or more of `"importer"`, `"librarian"`, or `"tool"`.
- `runtime`: How the host starts the background process.
- `commands`: Array of commands the plugin can run (at least one, typically `"run"` and `"preview"`).
- `capabilities`: Array of host API permissions requested by the plugin.

Optional top-level fields include `description`, `tags`, `enabledByDefault` (defaults to `true`), `healthCheck` (boolean), `resources` (array of lock names), `configuration`, `prompts`, `subscriptions`, `panels`, and `schemaAddendum`.

## Activity category tags

Set `tags` in `plugin.json` to classify the plugin on the Activity and Settings screens. Allowed values are:

- `"connector"`: Pulls external data into `raw/sources/` or enriches people and media.
- `"content-generation"`: Writes generated pages such as indexes, summaries, or reports.
- `"librarian"`: Organizes, links, or cleans up existing wiki pages.
- `"maintenance"`: Runs housekeeping checks or statistics.

## Runtime options

LLM Wiki starts your plugin directly without a shell and with a minimal set of environment variables (`PATH`, `TEMP`, `TMP`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `LANG`, `PYTHONIOENCODING=utf-8`, `PYTHONNOUSERSITE=1`).

Supported `runtime.kind` values:

- `"node"`: Runs Node.js (the bundled Node 22 runtime) on `runtime.entry` (a relative path such as `"worker.mjs"`). You can also set `"nodeVersion": ">=22.0.0"`.
- `"python"` or `"uv"`: Runs `runtime.executable` (defaulting to `"python"` or `"uv"`) with `runtime.args` (for example `["-u", "-s", "worker.py"]`).
- `"process"`: Runs a compiled binary at `runtime.executable` (for example `"bin/LlmWiki.OutlookConnector.exe"`).

You can also set `workingDirectory` (relative to the package root, defaults to `"."`) and `args` (passed directly without shell expansion).

## Commands

Each entry in `commands` defines an action the user or automation engine can invoke:

```json
{
  "id": "run",
  "title": "Sync new Outlook mail",
  "description": "Read messages newer than the last checkpoint.",
  "supportsCancel": true,
  "preview": false
}
```

- `preview: true` marks a dry-run command. During a preview run, `ctx.dryRun` is `true`, and `changes.submit`, `sources.submit`, and `state.write` will not modify disk files.
- `supportsCancel: true` enables the Stop button in the Activity UI and sends a `run.cancel` notification to the plugin when clicked.
- `resumable: true` says the command may be started again after the app or the background worker stopped in the middle of a run. When the project opens again, LLM Wiki starts such a run once more, with the same input and `ctx.trigger` set to `"resume"`. Only set it when a second start is safe: the plugin saves its progress with `ctx.state` (or checkpoints) and continues from there, or it rebuilds its output from scratch. A resumed run that is stopped again is not started a third time. Preview runs and runs with one-time setting overrides are never resumed.

## Health check hook

If `"healthCheck": true` is set in `plugin.json`, LLM Wiki can spawn the plugin in `"health"` mode and call `health.check` before running or when the user checks plugin status. Return `{ "healthy": true }` when dependencies (such as an open Outlook client or required tool) are ready, or `{ "healthy": false, "reason": "..." }` with a clear explanation when they are not.

## Resource locks

Use `resources` to prevent two runs from colliding on the same external application or wiki project:

- `"outlook-com"`: Ensures only one Outlook COM connector accesses Classic Outlook at a time.
- `"my-plugin:{{project}}"`: Replaces `{{project}}` with the current project path so two runs of the same plugin do not overlap on the same wiki.

## Event subscriptions and hooks

Plugins can react automatically to wiki lifecycle events by declaring `subscriptions` in `plugin.json`.

### Supported domain events

- `"app.startup"`: Fires once when a project opens.
- `"source.accepted"`: Fires when a connector or ingest pipeline accepts new source files.
- `"ingest.completed"`: Fires when an ingest run finishes.
- `"pages.changed"`: Fires when wiki pages are created, edited, or deleted.
- `"pages.searchable"`: Fires after pages are indexed for search.
- `"review.resolved"`: Fires when a user accepts or dismisses a review item.
- `"timer.fired"`: Fires on a repeating interval (`everySeconds`) or configured schedule.
- `"calendar.fired"`: Fires on calendar schedules (daily, weekly, or monthly slots configured in Activity Settings, including missed-slot catch-up).
- `"activity.completed"`: Fires when another activity (such as `"plugin:teams-people"` or `"ingest"`) finishes.

### Subscription fields

- `id`: Unique name for the subscription inside this plugin.
- `events`: Array of event types from the list above.
- `command`: Command ID to run (usually `"run"`).
- `pathPrefixes`: Optional array of relative path prefixes (for example `["wiki/"]`). Only events touching matching paths trigger the subscription.
- `ignoreAuthors`: Author strings to ignore. Note that a plugin never re-triggers on its own changes (`"plugin:<id>"`).
- `afterActivities`: Used with `"activity.completed"` to chain plugins (for example `["plugin:teams-people"]`).
- `minCumulativeCount`: Waits until at least this many items accumulate before triggering (useful for batching after several ingests).
- `debounceMs`: Coalescing window in milliseconds before running after an event arrives.
- `minIntervalMs`: Minimum gap in milliseconds between automatic runs.
- `everySeconds`: Interval in seconds for `"timer.fired"` subscriptions.
- `useDecisionStep`: When `true`, the host first spawns the plugin in `"evaluate"` mode and calls `events.evaluate` before starting a full run.
- `enabledByDefault`: Whether the subscription is active right after install. Every bundled plugin should provide a sensible default subscription (for example a `timer.fired` interval for connectors or `pages.changed` / `ingest.completed` for librarians) so it works out of the box and appears pre-configured in Activity Settings.
- **Global and per-project disablement:** Users can disable a plugin either across all projects or for a single wiki project in Settings. Disabled plugins are skipped by both manual runs and automatic event/timer triggers.

### Chain safety limits

To prevent infinite loops, the automation engine stops event chains at `MAX_CHAIN_DEPTH` (3 hops for general wiki events) and `MAX_ACTIVITY_CHAIN_STEPS` (8 hops for `activity.completed` chains), and skips any activity already present in `visitedActivities`.

### Decision hook (`events.evaluate`)

When `useDecisionStep` is `true`, the host calls `events.evaluate` with `{ projectPath, events, paths, state }` and expects one of three replies:

- `{ "action": "run", "input": { ... } }` to start a run immediately (optionally passing `input` data to `run.start`).
- `{ "action": "defer", "delayMs": 5000 }` to wait and ask again later.
- `{ "action": "ignore" }` to skip this batch of events.

## Managed data and rule files (`managedFiles`)

When a plugin reads or shares a JSON rulebook or configuration file (such as `.llm-wiki/people-rules.json`), declare it in `managedFiles` inside `plugin.json` so users can inspect and edit it directly in the plugin's Settings panel:

```json
"managedFiles": [
  {
    "id": "people-rules",
    "title": "People alias and ignore rules",
    "path": ".llm-wiki/people-rules.json",
    "scope": "project",
    "description": "Shared rule file mapping nicknames to wiki/people pages and listing words to ignore.",
    "help": "Plain-language hover tooltip explaining what this file does, where it lives, and its default when empty.",
    "defaultHeader": [
      "People Name and Directory Rules (.llm-wiki/people-rules.json)",
      "Comments (// or /* ... */) and trailing commas are allowed and preserved."
    ],
    "defaultContent": {
      "version": 1,
      "rules": []
    }
  }
]
```

- `scope: "project"` stores the file inside `.llm-wiki/` of the active wiki project (protected system files such as `.llm-wiki/project.json` or `.llm-wiki/api-token.json` cannot be claimed).
- `scope: "plugin"` stores the file inside `%APPDATA%\com.llmwiki.app\plugins\files\<plugin-id>\` when the file applies across all projects.
- `defaultHeader` provides the explanatory `//` comment lines written at the top of the file and kept intact whenever the file is saved.
- `suggestsFor` (optional) marks a file that holds suggestions for another managed file of the same plugin, for example rules the plugin proposes after it saw the same kind of routine item several times: `"suggestsFor": { "file": "mail-rules", "list": "rules" }`. The file holds `{ "suggestions": [ ... ] }`. Each suggestion is an entry for the target list plus a `fingerprint` (a stable id) and optional `evidence` (`[{ "title", "date", "reason" }]`); the fields `fingerprint`, `evidence`, `threadIds` and `options` are left out when the entry is accepted. A suggestion can offer several ways to write the entry in `options` (`[{ "label", ...fields }]`, narrowest first); the user picks one, and when the entry has a `pattern` the user can edit it before accepting. While there are suggestions, the Review page shows a **Suggestions** tab: **Accept** appends the entry to `list` in the target file, **Dismiss** removes the suggestion. A plugin should never apply its own suggestions, and should leave out a suggestion that equals an active entry. An optional `applyCommand` in `suggestsFor` names a command that applies the target file's rules to items imported earlier. The Suggestions tab then has a **Check and apply** button: it runs the command as a dry run first, shows the stats `threadsRemoved`, `threadsRebuilt` and `messagesToDigest` in a confirmation, and runs it for real only after the user confirms. Such a command must only count in a dry run, and removes files through `sources.submit` with `deletedIds`.

## Prompt templates and schema addendum

- `prompts`: Lists Markdown prompt files packaged with the plugin. Each entry specifies `id`, `title`, `file`, `role` (`"light"`, `"medium"`, `"heavy"`, or `"vision"`), and optional `description`. Users can edit these prompts in Settings (in the plugin's panel or on the All prompts page), try them on a sample with the prompt's model role, and restore the built-in text at any time. Only prompts that differ from the built-in text are stored, so a new version of your prompt file reaches every user who did not change it. Give each prompt a clear `title` and `description`: the editor shows them. Before sending prompts to the plugin in `run.start`, the host replaces `{{project}}`, `{{projectPath}}`, `{{today}}`, and `{{language}}`. A prompt used for triage (`promptId` in `sources.triage`) can also use the shared triage parts described in [Triage in a connector](host-apis.md#triage-in-a-connector).
- `schemaAddendum`: Optional relative path to a Markdown file whose contents can supplement the project's `schema.md` guidance when the plugin is active.
