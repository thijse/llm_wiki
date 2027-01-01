# LLM Wiki architecture

This document explains how LLM Wiki is built: which processes there are, what each one does, how they talk to each other, where data is stored, and which design choices were made along the way and why. It is meant for people who want to change the code. For using the app, see the [README](../README.md). For setup, checks and debugging, see [CONTRIBUTING.md](../CONTRIBUTING.md). For writing plugins, see the [plugin documentation](plugins/README.md).

## Words used in this document

| Word | Meaning |
|---|---|
| Source | An original document in `raw/sources/`. The app never changes it. |
| Page | A Markdown file in `wiki/` that the model or a person wrote. |
| Ingest | Turning a source into new or updated pages. |
| Window | The app's user interface: React code running in a web view. |
| Rust core | The Rust program that owns the window, files, search and the write gate. |
| Background worker | A Node process that runs all long work, so it does not depend on the window. |
| Port | A small interface that shared code uses instead of calling Tauri or the window's state, so the same code runs in the window and in the worker. |
| Write gate | The one function in the Rust core that every page write goes through. |
| Author | Who made a change: `user`, `ingest`, or a kind and a name such as `plugin:tag-index`. |
| Base version | A hash of the page as the writer read it. The write gate refuses the write if the page changed since. |
| Change record | The note the write gate keeps for every write: author, reason, run and version. |
| Owned section | A marked part of a page that only one author may change, such as a plugin's block. |
| Run | One piece of background work, shown on the Activity page. |
| Activity | A kind of background work that can be started, scheduled and configured, such as ingest or a plugin. |
| Review item | Something that needs a person: a lint finding, a possible duplicate, a held write or a proposal. |
| Proposal | A change a writer suggests instead of applying it. A person accepts it on the Review page. |
| Plugin | A separate program that adds an importer, a librarian or a tool. |
| Importer | A plugin that brings in sources from somewhere else. |
| Librarian | A plugin or built-in job that maintains pages, for example by adding links or tags. |

## What the app does

LLM Wiki reads your documents and builds a set of linked Markdown pages from them, and keeps those pages up to date. The idea, described in [llm-wiki.md](../llm-wiki.md), is that a language model does not search the raw documents again for every question. Instead it builds and maintains a wiki once, and keeps it current as new sources arrive.

A project has three layers:

- **Raw sources** in `raw/sources/`. The app never changes them.
- **The wiki** in `wiki/`. The model writes these pages, and people can edit them too.
- **The rules**: `schema.md` (how pages are structured) and `purpose.md` (what the wiki is for).

The three main operations are ingest (turn a source into wiki pages), query (answer questions from the wiki) and lint (find problems such as broken links or duplicate pages). `wiki/index.md` is the catalog of pages, and `wiki/log.md` records what happened when.

A project is a normal folder of Markdown files, so it can also be opened in Obsidian.

## Processes

LLM Wiki is a [Tauri](https://tauri.app/) desktop app. Tauri apps have a Rust program (the "core") and a web page shown in a window. LLM Wiki adds a Node.js background process and separate plugin processes.

```mermaid
flowchart LR
  W["Window<br/>React + TypeScript"] -- "Tauri commands and events" --> R["Rust core"]
  R -- "JSON-RPC over stdin/stdout" --> BW["Background worker<br/>Node.js"]
  BW -- "JSON-RPC over stdin/stdout" --> P["Plugin processes<br/>Node, Python, C#, other"]
  H["HTTP API<br/>127.0.0.1:19828"] --- R
  M["MCP server<br/>Node.js"] -- "HTTP" --> H
  C["Browser extension"] -- "HTTP, port 19827" --> R
```

| Process | What it does | Code |
|---|---|---|
| Window | Shows the screens, the editor and the settings. It starts work by asking the Rust core, and does not run background work itself. | `src/main.tsx`, `src/App.tsx`, `src/components/` |
| Rust core | Owns the window and tray, the write gate, file history, document conversion, the vector database, search, the chat agent and the HTTP servers. It starts and supervises the background worker. | `src-tauri/src/` |
| Background worker | Runs all long work: the ingest queue, embeddings, imports, the watched source folder, web clips, duplicate scan, lint, research, librarians, runs, and the plugin host. | `src/worker/` |
| Plugin processes | One separate process per plugin run, in any language. | started by `src/worker/plugin-runner.ts` |
| HTTP API | A local API on `127.0.0.1:19828` under `/api/v1`, protected by a token. It can be opened to the local network in the settings. | `src-tauri/src/api_server.rs` |
| Web clipper server | Receives pages from the browser extension in `extension/` on port 19827. | `src-tauri/src/clip_server.rs` |
| MCP server | Gives AI tools that support the Model Context Protocol (MCP) access to the wiki. Every tool calls the HTTP API; it never reads project folders itself. | `mcp-server/` |

### How the processes talk

- **Window and Rust core.** The window calls Rust through Tauri commands (`invoke`) and listens to Tauri events. All commands are registered in one macro in `src-tauri/src/lib.rs`. On the TypeScript side, only `src/commands/` may import `@tauri-apps/*`; everything else goes through it.
- **Rust core and worker.** They exchange JSON-RPC 2.0 messages, one per line, over the worker's standard input and output. Standard error carries log lines. The worker can call only the Rust commands on an allowlist (`WORKER_COMMANDS` in `src-tauri/src/worker/dispatch.rs`).
- **Window and worker.** The window reaches the worker through Rust (`worker_call`, `worker_notify` and related commands in `src/commands/worker.ts`). Worker events arrive in the window as Tauri events. Rust keeps the last 5,000 events, so a reloaded window can catch up.
- **Worker and plugins.** The same JSON-RPC line protocol over standard input and output. The shared TypeScript code for this is in `src/rpc/`.
- **HTTP API and worker.** API routes that start or control work (ingest, change submission, runs, plugins, reviews) are forwarded to the worker.

### Worker supervision

Rust starts the worker with the bundled Node on Windows, or the Node on the `PATH` elsewhere. If the worker stops, Rust restarts it after 1, 5 and then 30 seconds, and waits longer after repeated failures. While the worker is down, requests wait for it and the Activity page says so. On Windows the worker runs inside a Job Object, so closing the app also ends every program the worker started. The worker log is `logs/worker.log` in the app data folder.

## Code layout

### `src/` (TypeScript)

| Folder | What it holds |
|---|---|
| `commands/` | The only code that talks to Tauri: file access, change records, the write context (author and base version), worker calls, plugins, dialogs. |
| `ports/` | Small interfaces that shared workflow code uses for settings, activity, reviews, runs, workspace and chat. The window and the worker each provide their own version. |
| `worker/` | The worker's entry point, its port versions, and one `*-service.ts` per area (ingest, reviews, runs, imports, file sync, clips, duplicates, lint, research, librarians, embeddings, plugins, automation). |
| `lib/` | Workflow and domain logic: ingest, queue, search, embeddings, graph, lint, duplicates, change service, index entries, overviews, owned sections. Files named `*-client.ts` are the window's way to reach the matching worker service. |
| `rpc/` | The JSON-RPC peer and line framing used for every process link. |
| `stores/` | State stores for the window (Zustand). |
| `plugin-sdk/` | The TypeScript plugin SDK and the shared test cases all SDKs must pass. |
| `components/` | The React screens. |
| `i18n/` | The UI text in four languages. |

### `src-tauri/src/` (Rust)

| Module | What it does |
|---|---|
| `lib.rs` | Command registry, start-up, window close behaviour. |
| `write_gate.rs` | The write gate (see below). |
| `worker/` | Worker supervisor, command allowlist, event log, Windows Job Object, Node and script paths. |
| `plugins.rs` | Plugin data folder, Job Object per plugin run, plugin secrets in the system credential store. |
| `api_server.rs`, `clip_server.rs` | The HTTP API and the web clipper server. |
| `agent/` | The chat agent: runtime, tools, model provider, routing, skills, permissions, data policy. |
| `commands/` | Files, file history, file watcher, search, vector store, embeddings, image extraction, e-books, project maintenance, outside search, command-line model tools. |
| `panic_guard.rs` | Catches crashes inside commands, so one bad file cannot take down the app. |

### Folder rules

`.fallowrc.json` defines which folders may import from which. For example, `lib/` may not import from `components/`, and `worker/` may import `stores/` only for types. The quality checks fail when a new import breaks these rules. A second check, `src/ports/worker-boundary.test.ts`, follows the imports from the worker's entry point and fails if the worker would load React, the window's stores, `@tauri-apps/*` or the window's `*-client.ts` files.

## Data on disk

### In a project folder

```text
purpose.md, schema.md
raw/sources/          original documents, never changed by the app
raw/assets/           images and other files
wiki/                 the pages: index.md, log.md, overview.md, and folders
                      such as entities/, concepts/, sources/, synthesis/, media/
.llm-wiki/            the app's own files for this project
```

Important files in `.llm-wiki/`:

| What | Files |
|---|---|
| Change records and section owners | `changes/`, `section-owners/`, `write-owner.lock` |
| File history | `history/` |
| Ingest | `ingest-queue.json`, `ingest-cache.json`, `ingest-progress/` |
| Review, lint, runs, chat | `review.json`, `lint.json`, `runs.json`, `chats/` |
| Repeat-safe keys of outside requests (kept a day) | `repeat-keys.json` |
| Vectors | `lancedb/` |
| Plugin index entries and overviews | `index-entries.json`, `overviews.json` |
| Project identity | `project.json` |
| Watched folder and plugin imports | `file-snapshot.json`, `scheduled-import-db.json`, `staging/`, `importers/` |
| Triage of incoming items | `triage-cache.json`, `triage-inbox.json`, `triage-digests/`, `exclude.txt`, `triage-prompt-parts.json` |
| Rules for attachments, and each connector's own rules | `attachment-rules.json`, `mail-rules.json` (and other `managedFiles` of plugins) |
| Data policy for restricted sources | `data-policy.json` |
| The project's own versions of the app's prompts | `prompts.json` |

Each internal file has exactly one owner that writes it. For example, when the worker runs, only the worker writes `review.json` and `runs.json`; the window sends it changes instead.

### Outside the project

The app data folder holds `app-state.json` (the app settings, including the list of known projects), plugin packages, plugin settings and plugin state, and the logs. Plugin secrets are kept in the system credential store, never in files. Plugin settings are stored apart from `app-state.json`, because the window rewrites that file while it runs and would lose outside edits.

## The write gate

Every write to project content (`wiki/`, `raw/`, `purpose.md`, `schema.md`) goes through one function in the Rust core, `write_gate::write`. The chat agent, the file commands used by the window and the worker, the clipper and the API all use it. It records who changed what and why, and stops writers from overwriting each other.

**Authors.** Every write names an author: `user`, `ingest`, `external`, or `<kind>:<name>` where the kind is `agent`, `api`, `plugin`, `librarian` or `maintenance`. All authors except `user` and `external` must give a reason.

**Steps the gate takes:**

1. Take the project's write lock.
2. Compare the version the writer based its edit on (a hash of the content it read) with the current file. If they differ, nothing is written and the writer gets a conflict.
3. Refuse automated writes to pages marked `<!-- llm-wiki:no-agents -->` or with a matching `protected_from` field in the frontmatter.
4. Protect owned sections, marked with `<!-- owner:section:start -->` and `<!-- owner:section:end -->`. Only the owner may change a section. If a person edited inside a section since the owner last wrote it, the person's version wins.
5. Hold automated writes that would undo another author's latest change, or that keep flipping a page between two versions within a week. These become discussion items on the Review page. The gate checks the whole page, and also each owned section and each frontmatter field on its own, so an undo of one section is caught even when other text on the page changed too. Free text is not checked per part, and ingest merges are never held per part: ingest gets the recent changes as a note instead.
6. Write the file safely (temporary file, then rename), save the old version in the file history, and add a change record with time, author, reason, run, activity, version, and a short fingerprint (hash) of each owned section and frontmatter field for step 5.

**AI writers read first.** Code that lets an AI write must give it the recent changes by other authors (from `get_recent_changes`) before it edits, and must pass the version it based its edit on. In TypeScript this is done with `withWriteAuthor` and `basedOn` in `src/commands/write-context.ts`. Ingest, the chat agent, plugin `wiki.read`, the HTTP API and the MCP server all return recent changes for this reason.

The ideas come from Wikipedia: edit summaries, marked bot edits, and the rule against undoing the same change over and over.

## Main workflows

### Ingest

1. A source arrives in `raw/sources/` (dropped in, watched folder, web clip, plugin import or API).
2. It is added to the ingest queue, which is saved to disk and survives restarts. Unchanged files are skipped using a content hash cache.
3. Rust converts the document to text (PDF with pdfium, Office files, e-books; MinerU is optional for PDFs). Images are extracted and a vision model writes captions.
4. The model analyses the source first, then writes pages in a second step. Long sources are split into sections with checkpoints, so an interrupted ingest can resume.
5. New content is merged into existing pages by the model instead of overwriting them.
6. The app itself (not the model) updates `index.md`, `overview.md` and `log.md`.
7. Changed pages are embedded for search, and review items are created where a person should look.

The queue logic is in `src/lib/ingest-queue.ts`, the model steps in `src/lib/ingest.ts`, and the worker service in `src/worker/ingest-service.ts`.

#### Following one file through the code

This is the path a file takes when a user drops it on the Sources page. It touches every layer, so it is a good first read.

1. **Window.** The Sources page (`src/components/sources/sources-view.tsx`) calls `importSourceFiles` in `src/lib/source-lifecycle.ts`. That copies the file into `raw/sources/` and calls `enqueueBatch` on the `ingestQueue` port. In the window, that port is the ingest queue client (`src/lib/ingest-queue-client.ts`, installed in `src/ports/screen.ts`). The client does not run the work; it asks the worker.
2. **Window to worker.** The client calls `workerCall` in `src/commands/worker.ts`, which uses the Rust command `worker_call`. Rust passes the message to the worker as JSON-RPC.
3. **Worker.** `src/worker/ingest-service.ts` receives it and calls `enqueueBatch` in `src/lib/ingest-queue.ts`, which saves the queue to `.llm-wiki/ingest-queue.json`.
4. **Queue.** When the task's turn comes, the queue calls `autoIngest` in `src/lib/ingest.ts`.
5. **Parsing.** `autoIngest` asks the Rust core to convert the file to text with the `preprocess_file` command (`src-tauri/src/commands/fs.rs`).
6. **Model.** `autoIngest` sends the text to the model twice: once to analyse it, once to write pages. It reads recent changes to the pages it will touch first.
7. **Writing.** Each page is written with `writeFile` in `src/commands/fs.ts`, with the author `ingest` and the base version of the page it read. Rust's `write_file` command calls `write_gate::write` (`src-tauri/src/write_gate.rs`), which checks the version and owned sections and adds a change record.
8. **After writing.** The changed pages are embedded for search (`embedPage` in `src/lib/embedding.ts`), the run is recorded, and review items are added. The window hears about all of this through worker events and updates the Activity and Review pages.

### Search

Search runs in Rust (`src-tauri/src/commands/search.rs`). It combines word matching (title words count more than body words) with vector search over page chunks, and merges the ranked lists with reciprocal rank fusion (a simple way to combine several rankings). Related pages from the link graph are added. Embeddings are optional and can use any OpenAI-compatible endpoint; vectors are stored with LanceDB in `.llm-wiki/lancedb/`. All parts of the app use the same hybrid search.

### Runs, Activity and Review

Each piece of background work is recorded as a run and shown on the Activity page, where it can be started by hand, stopped, paused or retried.

- **After a crash.** Runs that were active when the app or the worker stopped are shown as interrupted, never as done. The ingest queue picks up its unfinished tasks again. A plugin command marked `resumable` in its manifest is started once more when the project opens (`src/worker/resume-runs.ts`); a resumed run that is interrupted again is not started a third time.
- **Retries from outside.** Outside programs can send a repeat-safe key when they start a plugin or librarian run or submit sources (the `Idempotency-Key` header in the HTTP API, `idempotency_key` in MCP). The same key while the work runs joins it; the same key within a day after it finished returns the saved result. Keys are kept in `.llm-wiki/repeat-keys.json` (`src/lib/repeat-keys.ts`), so they also work after the worker restarts. Failed or stopped work is not kept, so a retry tries again.
- **Updates.** The update banner says how many runs are still working and offers to remind the user when they finish, because installing an update closes the app. Findings that need a person (lint problems, possible duplicates, held writes, proposals from plugins, problems found by the weekly hub page review) all go to the Review page. A proposal stores the change it suggests; applying it goes through the worker and the write gate.

### Restricted data

A source or page can carry `data_class: restricted` in its frontmatter. The project's `.llm-wiki/data-policy.json` says which model providers may see such content; by default only a local Ollama model may. The rule is checked in three places: plugin model calls (`generateWithModelRole` in `src/lib/platform-services.ts`), ingest (`assertContentAllowedForProvider`, which stops the ingest of that source with a message), and the chat agent (`src-tauri/src/agent/data_policy.rs`, which leaves restricted pages out of search results and refuses to read them).

### The index

`wiki/index.md` is shared navigation. Ingest updates it, and the Rust core can rebuild it from the pages. Plugins never edit it directly: they register entries with the host's `index.register`, which stores them in `.llm-wiki/index-entries.json` and writes them into marked sections of the index.

## Plugins

Plugins add importers (bring in sources), librarians (maintain the wiki) and tools. The full documentation is in [docs/plugins/](plugins/README.md). The main points:

- **One process per run.** A plugin run is a separate process that talks JSON-RPC over standard input and output. A crashing plugin cannot crash the worker, Stop always works, and plugin packages cannot clash with the app's own packages. On Windows each run gets its own Job Object.
- **Any language.** Node is the default, because the app ships Node. There are SDKs for TypeScript, Python (run with `python` or `uv`) and C#. Shared test cases keep the SDKs in step.
- **Services, not file access.** Plugins never write wiki files directly. Anything that touches shared state, needs a secret or must be checked is a service the host offers: `wiki.read`, `wiki.search`, `changes.submit`, `sources.submit`, `index.register`, `models.generate` and others. One way in means one place to enforce the rules. Each service needs the matching capability in the plugin's manifest.
- **Safe imports.** An importer that lists all its items can let the host delete sources that disappeared, but only when it marks the listing as complete. A large deletion is held until the user confirms it.
- **Shared import steps.** Connectors keep what they fetched in a staging cache (`staging.*`), so files can be rebuilt without fetching again. Attachments are turned into text by `attachments.process`, which uses the same document reader as ingest; the question asked for each image and the names of decoration images are in `attachment-rules.json`.
- **Triage in two parts.** A connector that imports many small items first applies its own rules, which cost nothing: a rules file the user can edit (`managedFiles`), cleaning, and a short `triageText` per item. Then the host's shared triage step (`sources.triage`) hides secrets, drops bulk mail, reuses earlier verdicts, and, when the user turned AI filtering on, asks a model with the connector's own prompt. Prompts share editable parts (owner, HR rule, notes, project names from `purpose.md`). Items the model is unsure about get a second look from a stronger model and then wait in the Triage tab; low-value items become lines in a weekly digest. A verdict stores a fingerprint of its prompt, so a changed prompt leads to a new judgement, while the user's own choices are never replaced. `examples/plugins/triage-template-node` shows the whole pattern, with an optional AI rewrite of kept items. Mail, Teams chats, AI chats, meetings and Azure DevOps use it; the Git connector writes one slowly changing summary per repository and uses rules only. A connector that leaves rejected items out of a full listing names them in `presentIds`, so their earlier files are not treated as deleted.
- **Settings from a schema.** Settings forms are generated from a JSON schema in the plugin. Custom screens are optional and run in a sandbox.
- **Trust.** Protection is against mistakes, not malice. Plugins run with the user's rights, so install only plugins you trust.
- **Plain code first.** The built-in librarians are rule-based. On real data, plain code fixed more problems than AI linking, at no model cost.

## Build and packaging

- `npm run build:fast` builds a fast local version (no link-time optimisation, output in `src-tauri/target/fast/`). `npm run build:release` builds the optimised version.
- Before each build, `build:desktop` builds the MCP server, the frontend, the worker bundle (`dist-worker/worker.mjs`) and the bundled plugins (`dist-plugins/`).
- On Windows, the app ships Node 22 (`scripts/fetch-node.mjs` downloads it and checks its hash), the worker, the bundled plugins, the MCP server and the pdfium library. Plugins and the MCP server need nothing extra installed.
- The release profile keeps `panic = "unwind"` so `panic_guard` can catch a crash in a document parser.
- Quality checks have four levels (quick, standard, full, deep), described in `scripts/quality/README.md`.

## Design decisions and their history

This project is a fork of [nashsu/llm_wiki](https://github.com/nashsu/llm_wiki). Upstream changes are still taken over by hand, so some choices below aim to keep upstream changes easy to apply.

### Background work moved out of the window

Upstream ran most workflow code (ingest, embeddings, imports, lint, duplicates) inside the window. Hiding or reloading the window, or the browser slowing down its timers, could stop or break that work. The fork moved it to a Node background worker that Rust starts and supervises. Node was chosen over a rewrite in Rust because the code already ran in Node in the tests, so no rewrite was needed; a full Rust rewrite was judged much larger and riskier. Workflows moved one at a time behind a setting, and once the worker could do everything, the window's own copy of the background code was removed (`2eb74d7`, `8089d03`, `2cc93b1`).

### Ports instead of moving files

The workflow files stayed in `src/lib/`. Their ties to Tauri and to the window's stores go through ports, with one version for the window and one for the worker. This keeps upstream changes applying cleanly, and let the same code run in either place during the move (`74e6146`, `f107f65`).

### One protocol for every process link

Rust and the worker, and the worker and plugins, all use JSON-RPC over standard input and output. That means one protocol, one set of tools and one set of tests.

### One write gate in Rust

Before the write gate, every write from the window was labelled "human" and every agent or API write "agent", with no reason and no version check, so writers could overwrite each other. The chat agent, the API and the editor already wrote through Rust, so Rust became the one place for locks, version checks, section protection and authors (`05185ea`, `515c71f`, `76e4deb`, `bbdc1a0`).

### Everything that needs a person goes to Review

The separate Lint screen was removed and its findings moved to the Review page; the duplicate scan became a Review tab (`bc26a6d`, `e49316b`). Review item IDs are based on content, so a resolved item stays resolved.

### Mail through a plugin

A built-in `.eml` mail import was added and then removed (`cbd792e`). Mail now comes in through an Outlook connector written as a C# plugin, on top of the C# plugin SDK and a shared mail library.

### Triage prompts belong to the connector

At first one host prompt judged every kind of item, and the prompt a connector declared was never used. Mail, chat and AI conversations need different questions: an AI chat is judged by the questions asked, a chat week by who said what, and a mail thread by its senders and list headers. Each connector now brings its own editable prompt and its own short view of an item, and the host keeps what all of them share: secret hiding, the verdict cache, precedents, the inbox and the digest. Rules without a model run first, because they are free and the user can see why an item was left out.

### Prompts the user can change

Every prompt opens in the same editor in Settings (Activity, All prompts): a Markdown toolbar, a preview with the `{{placeholders}}` filled in, a list of inserts with their current text, and Try it, which sends the text with a sample to the model. Plugin prompts are stored with the plugin's settings. The app's own prompts (ingest analysis, writing rules and merging, the AI lint check, image descriptions and the chat agent's opening) are stored per project in `.llm-wiki/prompts.json` (`src/lib/builtin-prompts.ts`). Only the instructions can be changed: the answer format the app parses, the output language and the project context are always added by the code, so a changed prompt cannot break the parser. In both places only texts that differ from the built-in ones are stored, so an improved built-in prompt still reaches everyone who did not change it. The Rust chat agent reads the same file; a test keeps its built-in text equal to the window's copy. Image descriptions made with a changed prompt get their own cache entries.

### Choices that were reversed

| First choice | Later choice |
|---|---|
| Combining search methods with rank fusion was removed after a test found no gain with two methods (`21a9e7d`). | Hybrid search of words and vectors came back and is now used everywhere (`3948169`, `7584827`). |
| "Save to Wiki" from chat used a lighter link step (`2cf576c`). | It went back to a full ingest, to keep the most knowledge (`82561c8`). |
| Web clips were ingested directly. | They go through the ingest queue like other sources (`e600a42`). |
| File history was always on. | It is opt-in and limited in size (`d81949f`). |
| The background worker was optional (`2eb74d7`). | It is the only place background work runs (`2cc93b1`). |
