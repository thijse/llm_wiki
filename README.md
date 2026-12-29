# LLM Wiki Frontier

<p align="center">
  <img src="logo.jpg" width="128" height="128" style="border-radius: 22%;" alt="LLM Wiki Logo">
</p>

<p align="center">
  <strong>A personal knowledge base that builds itself.</strong><br>
  LLM reads your documents, builds a structured wiki, and keeps it current.
</p>

> **About this fork.** LLM Wiki Frontier is a community fork of [LLM Wiki](https://github.com/nashsu/llm_wiki) by nash_su. It started with my own changes. Along the way I also took in [37 pull requests](#taken-from-pull-requests-to-the-original-project) that other people had sent to nash_su's original project.
>
> To be clear, this is **not** meant as an alternative to nash_su's version. At best, it is a place to try out new features early. This version is less tested, things may (and will) break, and nobody promises support, so you use it at your own risk. If you want something stable and well tested, that you can trust with your valuable knowledge, please use the [original LLM Wiki](https://github.com/nashsu/llm_wiki).

<p align="center">
  <a href="#features">Features</a> •
  <a href="#what-is-llm-wiki">What is LLM Wiki?</a> •
  <a href="#credits">Credits</a> •
  <a href="#plugins-bring-in-your-own-sources">Plugins</a> •
  <a href="#tech-stack">Tech Stack</a> •
  <a href="#installation">Installation</a> •
  <a href="#license">License</a>
</p>

<p align="center">
  English | <a href="README_CN.md">中文</a> | <a href="README_JA.md">日本語</a> | <a href="README_KO.md">한국어</a>
</p>

---

<p align="center">
  <img src="assets/overview.jpg" width="100%" alt="Overview">
</p>

## Features

### From the original LLM Wiki

- **Two-Step Chain-of-Thought Ingest**: the LLM analyzes first, then generates wiki pages with source traceability and an incremental cache
- **Multimodal Image Ingestion**: extract embedded images from PDFs, generate factual captions with a vision LLM, and show them in image-aware search results with a lightbox preview and a jump to the source
- **Multi-format Document Parsing**: ingest PDF, Office documents, EPUB/MOBI, Org mode, images, media, web clips, and batches of URLs, with built-in, cloud, or local MinerU PDF processing
- **Flexible Model Configuration**: configure models per project, route Chat and Ingest independently, and manage custom providers, headers, and streaming output
- **Source-grounded Retrieval**: use Read Sources Only mode to answer exclusively from original imported material
- **Project Management & Migration**: export and import complete project archives across devices, and rebuild the Wiki index from existing pages
- **4-Signal Knowledge Graph**: a relevance model that uses direct links, source overlap, Adamic-Adar (a score for shared neighbours), and type affinity
- **Louvain Community Detection**: automatic discovery of knowledge clusters, with a score for how closely each cluster holds together
- **Graph Insights**: shows surprising connections and knowledge gaps, with one-click Deep Research
- **Vector Semantic Search**: optional retrieval by meaning (embeddings) through LanceDB. It supports any OpenAI-compatible endpoint
- **Persistent Ingest Queue**: processes one item at a time, recovers after a crash, and lets you cancel, retry, and watch progress
- **Folder Import**: imports a folder and all its subfolders, keeps the folder structure, and gives the folder names to the LLM as a hint for sorting
- **Source Folder Auto-Watch**: detects external changes in `raw/sources/` and keeps ingest/delete cleanup in sync
- **Deep Research**: the LLM picks search topics, runs several web searches through Tavily, SerpApi, or SearXNG, and ingests the results into the wiki automatically
- **Rust Backend Chat Agent**: a tool-using chat runtime with wiki/source/graph/web retrieval, workspace file generation, shell approval, cancellation, and streaming tool events
- **Agent Skills**: scan and enable local `SKILL.md` folders, select skills with `/skill`, and let the Agent read skill instructions on demand
- **Generated Outputs Preview**: Agent-created Markdown, HTML, images, and other workspace files appear as outputs with preview and quick folder access
- **Mermaid Diagram Rendering**: render Mermaid code blocks directly in chat and preview, with compact syntax-error cards instead of raw parser output
- **Async Review System**: the LLM flags items for a person to decide, with predefined actions and search queries prepared in advance
- **Chrome Web Clipper**: save a web page with one click and ingest it into the knowledge base automatically
- **Local HTTP API + MCP Server + AI Agent Skill**: a built-in `127.0.0.1:19828` JSON API and bundled MCP server for hybrid search, file read, graph traversal, source rescan, and ingest queue control; ready-made [agent skill](https://github.com/nashsu/llm_wiki_skill) installs into Claude Code / Codex with one command (`npx skills add …`)

### Added in this fork

- **Plugins and connectors**: bring in mail, chats, meetings, tasks, documents, and code from other tools with plugins written in TypeScript, C#, or Python. See [Plugins](#plugins-bring-in-your-own-sources).
- **Activities and triggers**: every automatic job has a card on the Activity page and can run by hand, on a timer, at a set time, or after another job finishes. See [section 21](#21-activities-and-when-they-run).
- **Model roles**: give fast, medium, deep, and image tasks each their own model and thinking level, then choose which role Chat, Ingest, and each plugin use.
- **Triage of incoming sources**: hide passwords and similar secrets, drop newsletters and noise, and ask you about the items the app is unsure of on a Triage tab.
- **People and Triage tabs on the Review page**: settle unclear name matches and unclear sources once, and the app remembers your answer.
- **Background worker and write gate**: a separate background program does ingest, folder watching, librarians, and plugins. Every automatic change checks that the page did not change in the meantime, keeps your own sections, and is recorded in a change history.
- **Built-in librarians**: list builders, dated source links, people-name matching, and weekly and monthly activity lists.
- **Quality checks**: quick, standard, and full levels of tests and linters. See [scripts/quality/README.md](scripts/quality/README.md).

### Taken from pull requests to the original project

Other contributors sent these pull requests to the original LLM Wiki. They are not merged there yet, so this fork took them in, added tests where they had none, and fixed what the review found. Each item names its author and links to the original pull request.

- Drag and drop files and folders onto Sources (yujingz, [#661](https://github.com/nashsu/llm_wiki/pull/661))
- Freely resizable side panels (StevenGuo42, [#835](https://github.com/nashsu/llm_wiki/pull/835))
- A Clear queue button for the ingest queue (mehmeemow, [#690](https://github.com/nashsu/llm_wiki/pull/690))
- Long sources are written section by section (StevenGuo42, [#846](https://github.com/nashsu/llm_wiki/pull/846))
- When the model's answer is cut off during ingest, the analysis is done again in smaller parts (elementlo, [#798](https://github.com/nashsu/llm_wiki/pull/798))
- Support for Claude 5.x models (guifioreze, [#852](https://github.com/nashsu/llm_wiki/pull/852)), with Claude Sonnet 5.5 as the default Anthropic model (Anandb71, [#850](https://github.com/nashsu/llm_wiki/pull/850))
- Thinking controls for Zhipu GLM models (HUAN2022A, [#748](https://github.com/nashsu/llm_wiki/pull/748)), and one more try with thinking turned off when a model answers with reasoning only (HUAN2022A, [#755](https://github.com/nashsu/llm_wiki/pull/755))
- The app language changes at once, and the rest of the screens are translated (james033872, [#869](https://github.com/nashsu/llm_wiki/pull/869))
- Hungarian as an output language (zoli90, [#861](https://github.com/nashsu/llm_wiki/pull/861))
- AI scoring of review items (bmdy5, [#742](https://github.com/nashsu/llm_wiki/pull/742))
- Duplicate detection that shows how far the scan has got (bmdy5, [#741](https://github.com/nashsu/llm_wiki/pull/741))
- MCP tools to check, pause, resume, and retry the ingest queue (Kinghammer1, [#656](https://github.com/nashsu/llm_wiki/pull/656))
- A faster knowledge sidebar for large wikis (zhengyi73, [#859](https://github.com/nashsu/llm_wiki/pull/859))
- Recent projects whose folder is gone are marked, and can be cleaned up (annieyii, [#865](https://github.com/nashsu/llm_wiki/pull/865))
- Deep Research says what is missing before it can run (FlyAIBox, [#744](https://github.com/nashsu/llm_wiki/pull/744))

<details>
<summary>20 smaller fixes</summary>

- The web clipper's local server refuses requests from other websites and will not write files outside the project (xkvrum1n, [#272](https://github.com/nashsu/llm_wiki/pull/272))
- Frontmatter values that the model writes over several lines are put on one line (AndrewDongminYoo, [#561](https://github.com/nashsu/llm_wiki/pull/561))
- Lint takes the type of a new page from its folder, and matches review items by title (HUAN2022A, [#753](https://github.com/nashsu/llm_wiki/pull/753))
- Stopping one task can no longer stop another task because of a colon in its name (chuenchen309, [#586](https://github.com/nashsu/llm_wiki/pull/586))
- Chat through the local API and MCP uses the model chosen for Chat (johnsonafool, [#730](https://github.com/nashsu/llm_wiki/pull/730))
- Chinese, Japanese, and Korean date formats in Excel files are read correctly (kevin-hans, [#738](https://github.com/nashsu/llm_wiki/pull/738))
- File names that contain `]` are no longer damaged when source lists are merged (wanderer-yk, [#797](https://github.com/nashsu/llm_wiki/pull/797))
- Review items are kept even when the model forgets to close them (klm-1012, [#804](https://github.com/nashsu/llm_wiki/pull/804))
- Building the search index for many pages at once gets more time (grandeplay, [#830](https://github.com/nashsu/llm_wiki/pull/830))
- The ingest queue keeps its state when saving it fails (Zilvren, [#831](https://github.com/nashsu/llm_wiki/pull/831))
- A `]` inside a quoted frontmatter list item is read correctly (StevenGuo42, [#834](https://github.com/nashsu/llm_wiki/pull/834))
- Locked page titles stay valid when they are written back (StevenGuo42, [#836](https://github.com/nashsu/llm_wiki/pull/836))
- Pages are merged instead of replaced when the source did not change (StevenGuo42, [#838](https://github.com/nashsu/llm_wiki/pull/838))
- The model sees the pages that already exist for this source and for other sources (StevenGuo42, [#839](https://github.com/nashsu/llm_wiki/pull/839))
- English pages that explain a term in Chinese are no longer dropped (StevenGuo42, [#842](https://github.com/nashsu/llm_wiki/pull/842))
- Log entries no longer contain frontmatter (StevenGuo42, [#843](https://github.com/nashsu/llm_wiki/pull/843))
- The model is told the exact link to the source page (StevenGuo42, [#844](https://github.com/nashsu/llm_wiki/pull/844))
- Requests to MinerU Cloud no longer fail because of the app window's address (A2chitect, [#857](https://github.com/nashsu/llm_wiki/pull/857))
- The MCP library is updated to version 1.32.0 for a security fix (skytale-bot, [#863](https://github.com/nashsu/llm_wiki/pull/863))
- Search scores by meaning no longer change with the number of results you ask for (RamiNoodle733, [#868](https://github.com/nashsu/llm_wiki/pull/868))

</details>

## What is LLM Wiki?

LLM Wiki is a cross-platform desktop application that turns your documents into an organized, interlinked knowledge base, automatically. Instead of traditional RAG (retrieve-and-answer from scratch every time), the LLM **incrementally builds and maintains a persistent wiki** from your sources. Knowledge is compiled once and kept current, not re-derived on every query.

This project is based on [Karpathy's LLM Wiki pattern](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f), a method for building personal knowledge bases using LLMs. llm_wiki is created and maintained by [nash_su](https://x.com/nash_su), who implemented the core ideas as a full desktop application with significant enhancements.

<p align="center">
  <img src="assets/llm_wiki_arch.png" width="100%" alt="LLM Wiki Architecture">
</p>

## Credits

The foundational methodology comes from **Andrej Karpathy**'s [llm-wiki.md](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f), which describes the pattern of using LLMs to incrementally build and maintain a personal wiki. The original document is an abstract design pattern; this project is a concrete implementation with substantial extensions.

## What We Kept from the Original

The core architecture follows Karpathy's design faithfully:

- **Three-layer architecture**: the raw sources (never changed), the wiki (written by the LLM from the sources), and the schema (the rules and settings for how the wiki is written)
- **Three core operations**: Ingest, Query, Lint
- **index.md** as the content catalog and LLM navigation entry point
- **log.md** as the chronological operation record with parseable format
- **[[wikilink]]** syntax for cross-references
- **YAML frontmatter** on every wiki page
- **Obsidian compatibility**: the wiki directory works as an Obsidian vault
- **Human curates, LLM maintains**: the basic division of roles

<p align="center">
  <img src="assets/5-obsidian_compatibility.jpg" width="100%" alt="Obsidian Compatibility">
</p>

## What We Changed & Added

### 1. From CLI to Desktop Application

The original is an abstract pattern document designed to be copy-pasted to an LLM agent. We built it into a **full cross-platform desktop application** with:

- **Three-column layout**: Knowledge Tree / File Tree (left) + Chat (center) + Preview (right)
- **Icon sidebar** for switching between Wiki, Sources, Search, Graph, Lint, Review, Deep Research, Settings
- **Custom resizable panels**: drag to resize the left and right panels, within a minimum and maximum width
- **Activity panel**: live processing status that shows ingest progress file by file
- **All state persisted**: conversations, settings, review items, and project configuration survive restarts
- **Scenario templates**: Research, Reading, Personal Growth, Business, and General. Each one fills in purpose.md and schema.md in advance

### 2. Purpose.md: The Wiki's Soul

The original has Schema (how the wiki works) but no formal place for **why** the wiki exists. We added `purpose.md`:

- Defines goals, key questions, research scope, evolving thesis
- LLM reads it during every ingest and query for context
- LLM can suggest updates based on usage patterns
- Different from schema: schema holds the structural rules, purpose holds the direction and intent

### 3. Two-Step Chain-of-Thought Ingest

The original describes a single-step ingest where the LLM reads and writes simultaneously. We split it into **two sequential LLM calls** for significantly better quality:

```
Step 1 (Analysis): LLM reads source → structured analysis
  - Key entities, concepts, arguments
  - Connections to existing wiki content
  - Contradictions & tensions with existing knowledge
  - Recommendations for wiki structure

Step 2 (Generation): LLM takes analysis → generates wiki files
  - Source summary with frontmatter (type, title, sources[])
  - Entity pages, concept pages with cross-references
  - Updated index.md, log.md, overview.md
  - Review items for human judgment
  - Search queries for Deep Research
```

Additional ingest enhancements beyond the original:

- **SHA256 incremental cache**: before ingest, the app computes a fingerprint (hash) of each source file's content. Unchanged files are skipped automatically, which saves LLM tokens and time
- **Persistent ingest queue**: items are processed one at a time, so LLM calls never overlap. The queue is saved to disk and survives an app restart. Failed tasks are retried automatically up to 3 times
- **Folder import**: imports a folder and all its subfolders and keeps the folder structure. The folder path is passed to the LLM as a hint for sorting (for example, "papers > energy" helps it categorize the content)
- **Source folder auto-watch**: files added, edited, or deleted in `raw/sources/` outside the app are picked up automatically and reuse the same ingest/delete lifecycle as in-app actions
- **Queue visualization**: the Activity Panel shows a progress bar and the pending, processing, and failed tasks, with cancel and retry buttons
- **Auto-embedding**: when vector search is enabled, new pages are automatically embedded after ingest
- **Source traceability**: every generated wiki page includes a `sources: []` field in YAML frontmatter, linking back to the raw source files that contributed to it
- **overview.md auto-update**: the global summary page is regenerated on every ingest, so it reflects the latest state of the wiki
- **Guaranteed source summary**: a fallback ensures a source summary page is always created, even if the LLM omits it
- **Language-aware generation**: the LLM responds in the user's configured language (English or Chinese)
- **Progressive Sources view**: large source folders are drawn bit by bit while you scroll, so big source collections stay responsive

### 4. Knowledge Graph with Relevance Model

<p align="center">
  <img src="assets/3-knowledge_graph.jpg" width="100%" alt="Knowledge Graph">
</p>

The original mentions `[[wikilinks]]` for cross-references but has no graph analysis. We built a **full knowledge graph visualization and relevance engine**:

**4-Signal Relevance Model:**

| Signal         | Weight | Description                                                       |
| -------------- | ------ | ----------------------------------------------------------------- |
| Direct link    | ×3.0  | Pages linked via `[[wikilinks]]`                                |
| Source overlap | ×4.0  | Pages sharing the same raw source (via frontmatter `sources[]`) |
| Adamic-Adar    | ×1.5  | Pages sharing common neighbors (weighted by neighbor degree)      |
| Type affinity  | ×1.0  | Bonus for same page type (entity↔entity, concept↔concept)       |

**Graph Visualization (sigma.js + graphology + ForceAtlas2):**

- Node colors by page type or community, sizes scaled by link count (√ scaling)
- Edge thickness and color by relevance weight (green=strong, gray=weak)
- Hover interaction: neighbors stay visible, non-neighbors dim, edges highlight with relevance score label
- Zoom controls (ZoomIn, ZoomOut, Fit-to-screen)
- Position caching prevents layout jumps when data updates
- Legend switches between type counts and community info based on coloring mode

### 5. Louvain Community Detection

Not in the original. Automatic discovery of knowledge clusters using the **Louvain algorithm** (graphology-communities-louvain):

- **Auto-clustering**: discovers which pages naturally group together based on link topology, independent of predefined page types
- **Type / Community toggle**: switch between coloring nodes by page type (entity, concept, source...) or by discovered knowledge cluster
- **Cohesion scoring**: each community gets a score for how densely its pages link to each other (actual edges divided by possible edges). Clusters with low cohesion (below 0.15) are flagged with a warning
- **12-color palette**: clusters are clearly told apart by color
- **Community legend**: shows top node label, member count, and cohesion per cluster

<p align="center">
  <img src="assets/kg_community.jpg" width="100%" alt="Louvain Community Detection">
</p>

### 6. Graph Insights: Surprising Connections & Knowledge Gaps

Not in the original. The system **automatically analyzes graph structure** to surface actionable insights:

**Surprising Connections:**

- Detects unexpected relationships: cross-community edges, cross-type links, peripheral↔hub couplings
- Composite surprise score ranks the most noteworthy connections
- Dismissable: mark connections as reviewed so they don't reappear

**Knowledge Gaps:**

- **Isolated pages** (degree ≤ 1): pages with few or no connections to the rest of the wiki
- **Sparse communities** (cohesion < 0.15, ≥ 3 pages): knowledge areas with weak internal cross-references
- **Bridge nodes** (connecting 3+ clusters): key junction pages that hold multiple knowledge areas together

**Interactive:**

- Click any insight card to **highlight** corresponding nodes and edges in the graph; click again to deselect
- Knowledge gaps and bridge nodes have a **Deep Research button**. It starts research with topics the LLM picks for your field (it reads overview.md and purpose.md for context)
- Research topic shown in an **editable confirmation dialog** before starting, so the user can refine the topic and search queries

<p align="center">
  <img src="assets/kg_insights.jpg" width="100%" alt="Graph Insights">
</p>

### 7. Optimized Query Retrieval Pipeline

The original describes a simple query where the LLM reads relevant pages. We built a **multi-phase retrieval pipeline** with optional vector search and budget control:

```
Phase 1: Tokenized Search
  - English: word splitting + stop word removal
  - Chinese: CJK bigram tokenization (每个 → [每个, 个…])
  - Title match bonus (+10 score)
  - Searches both wiki/ and raw/sources/

Phase 1.5: Vector Semantic Search (optional)
  - Embedding via any OpenAI-compatible /v1/embeddings endpoint
  - Stored in LanceDB (Rust backend) for fast ANN retrieval
  - Cosine similarity finds semantically related pages even without keyword overlap
  - Results merged into search: boosts existing matches + adds new discoveries

Phase 2: Graph Expansion
  - Top search results used as seed nodes
  - 4-signal relevance model finds related pages
  - 2-hop traversal with decay for deeper connections

Phase 3: Budget Control
  - Configurable context window: 4K → 1M tokens
  - Proportional allocation: 60% wiki pages, 20% chat history, 5% index, 15% system
  - Pages prioritized by combined search + graph relevance score

Phase 4: Context Assembly
  - Numbered pages with full content (not just summaries)
  - System prompt includes: purpose.md, language rules, citation format, index.md
  - LLM instructed to cite pages by number: [1], [2], etc.
```

**Vector Search** is fully optional. It is disabled by default, and you enable it in Settings with its own endpoint, API key, and model. When disabled, the pipeline falls back to tokenized search + graph expansion. Benchmark: overall recall improved from 58.2% to 71.4% with vector search enabled.

### 8. Multi-Conversation Chat with Persistence

The original has a single query interface. We built **full multi-conversation support**:

- **Independent chat sessions**: create, rename, delete conversations
- **Conversation sidebar**: quick switching between topics
- **Per-conversation persistence**: each conversation saved to `.llm-wiki/chats/{id}.json`
- **Configurable history depth**: limit how many messages are sent as context (default: 10)
- **Cited references panel**: a collapsible section on each response that shows which wiki pages were used, grouped by type with icons
- **Reference persistence**: cited pages are stored directly in the message data, so they stay the same across restarts
- **Regenerate**: re-generate the last response with one click (this removes the last pair of user and assistant messages and sends the question again)
- **Save to Wiki**: archive valuable answers to `wiki/queries/`, then auto-ingest to extract entities/concepts into the knowledge network

### 9. Rust Backend Chat Agent & Skills

Not in the original. Chat now runs through a Rust backend Agent runtime rather than a browser-only TypeScript loop:

- **Tool-using Agent**: can choose wiki search, source search, graph search, web search, AnyTXT, workspace file tools, approved shell commands, and skill file reads
- **Skill management**: scan project and user skill folders, enable or disable skills, and pick a skill per conversation with `/skill` completion
- **Generated workspace outputs**: files produced by Agent tools are kept under `agent-workspace/`, shown as generated outputs, and can be previewed or opened from the chat
- **User interaction forms**: skills can ask for structured user input such as single choice, multiple choice, or free text without hardcoding skill-specific UI
- **Safer execution model**: project workspace commands can continue smoothly, while external shell commands still require explicit approval

### 10. Thinking / Reasoning Display

Not in the original. For LLMs that emit `<think>` blocks (DeepSeek, QwQ, etc.):

- **Streaming thinking**: while the answer is generated, a rolling 5-line display shows the thinking, with older lines fading out
- **Collapsed by default**: thinking blocks are hidden after completion. Click to expand them
- **Visual separation**: thinking content is shown in distinct style, separate from the main response

### 11. Markdown Rendering: KaTeX Math & Mermaid Diagrams

Not in the original. Rich Markdown rendering across chat and preview:

- **KaTeX rendering**: inline `$...$` and block `$$...$$` formulas rendered via remark-math + rehype-katex
- **Milkdown math plugin**: the preview editor renders math natively via @milkdown/plugin-math
- **Auto-detection**: bare `\begin{aligned}` and other LaTeX environments automatically wrapped with `$$` delimiters
- **Unicode fallback**: more than 100 symbol mappings (such as α, ∑, ≤, and the right arrow) for simple inline notation outside math blocks
- **Mermaid code blocks**: fenced `mermaid` diagrams render directly as flowcharts, sequence diagrams, and other Mermaid-supported visuals
- **Compact Mermaid errors**: syntax failures are captured inside a small error card instead of spilling raw parser output into the chat
- **Marked comment sections**: for comment pairs such as `<!-- tool:notes:start -->` … `<!-- tool:notes:end -->`, rules in **Settings**, under **Interface**, choose per name (with `*` wildcards) whether the reader hides the markers and their content, hides only the markers, or shows everything. Markers without a rule stay visible, and the file itself is never changed

### 12. Review System (Async Human-in-the-Loop)

The original suggests staying involved during ingest. We added an **asynchronous review queue**:

- LLM flags items needing human judgment during ingest
- **Predefined action types**: Create Page, Deep Research, and Skip. The list is fixed so the LLM cannot make up other actions
- **Search queries generated at ingest time**: the LLM generates in advance optimized web search queries for each review item
- The user handles reviews when it suits them. This doesn't block ingest

### 13. Deep Research

<p align="center">
  <img src="assets/1-deepresearch.jpg" width="100%" alt="Deep Research">
</p>

Not in the original. When the LLM identifies knowledge gaps:

- **Web search** via Tavily, SerpApi, or SearXNG finds relevant sources with full content extraction (no truncation)
- **Provider-specific configuration**: Tavily and SerpApi use independent API keys; SerpApi supports selectable engines, while SearXNG uses a configured instance URL and search categories
- **Multiple search queries** per topic: the LLM writes them at ingest time and tunes them for search engines
- **LLM-optimized research topics**: when research starts from Graph Insights, the LLM reads overview.md and purpose.md to generate domain-specific topics and queries (not generic keywords)
- **User confirmation dialog**: the topic and search queries are shown for review, and can be edited, before research starts
- **LLM synthesizes** findings into a wiki research page with cross-references to existing wiki
- **Thinking display**: `<think>` blocks are shown as collapsible sections while the findings are combined, and the view scrolls to the latest content automatically
- **Auto-ingest**: research results are automatically processed to extract entities/concepts into the wiki
- **Task queue** with 3 concurrent tasks
- **Research Panel**: a sidebar panel of its own that grows and shrinks with its content and shows progress live

### 14. Browser Extension (Web Clipper)

<p align="center">
  <img src="assets/4-chrome_extension_webclipper.jpg" width="100%" alt="Chrome Extension Web Clipper">
</p>

The original mentions Obsidian Web Clipper. We built a **dedicated Chrome Extension** (Manifest V3):

- **Mozilla Readability.js** for accurate article extraction (strips ads, nav, sidebars)
- **Turndown.js** for converting HTML to Markdown, including tables
- **Project picker**: choose which wiki to clip into (supports multi-project)
- **Local HTTP API** (port 19827, tiny_http): lets the extension and the app talk to each other
- **Auto-ingest**: clipped content automatically triggers the two-step ingest pipeline
- **Clip watcher**: checks every 3 seconds for new clips and processes them automatically
- **Offline preview**: shows the extracted content even when the app is not running

### 15. Multi-format Document Support

The original focuses on text/markdown. We support structured extraction preserving document semantics:

| Format       | Method                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| PDF          | Built-in pdf-extract (Rust) with file caching; optional MinerU Cloud, Local API, or Pipeline parsing for complex layouts |
| DOCX         | docx-rs: turns headings, bold and italic text, lists, and tables into structured Markdown                                |
| PPTX         | ZIP + XML: extraction slide by slide, keeping headings and lists                                                         |
| XLSX/XLS/ODS | calamine: correct cell types, support for several sheets, Markdown tables                                                |
| EPUB/MOBI    | Turns electronic book metadata, chapters, and body text into content ready for ingest                                    |
| Images       | Native preview (png, jpg, gif, webp, svg, etc.)                                                                          |
| Video/Audio  | Built-in player                                                                                                          |
| Web clips    | Readability.js and Turndown.js produce clean Markdown                                                                    |

> MinerU is optional. Use MinerU Cloud, an official Local API endpoint, or Local Pipeline mode for complex PDFs. Local modes keep processing on your machine, and extracted images are stored in the project-managed `wiki/media` directory. If MinerU fails, LLM Wiki falls back to the built-in parser.

### 16. File Deletion with Cascade Cleanup

The original has no deletion mechanism. We added **intelligent cascade deletion**:

- Deleting a source file removes its wiki summary page
- **3-method matching** finds related wiki pages: frontmatter `sources[]` field, source summary page name, frontmatter section references
- **Shared entity preservation**: entity and concept pages linked to multiple sources only have the deleted source removed from their `sources[]` array, not deleted entirely
- **Index cleanup**: removed pages are purged from index.md
- **Wikilink cleanup**: dead `[[wikilinks]]` to deleted pages are removed from remaining wiki pages

### 17. Configurable Context Window

Not in the original. Users can configure how much context the LLM receives:

- **Slider from 4K to 1M tokens**: adapts to what each LLM can handle
- **Proportional budget allocation**: larger windows get proportionally more wiki content
- **60/20/5/15 split**: 60% for wiki pages, 20% for chat history, 5% for the index, and 15% for the system prompt

### 18. Cross-Platform Compatibility

The original is platform-agnostic (abstract pattern). We handle concrete cross-platform concerns:

- **Path normalization**: one shared `normalizePath()` function, used in more than 22 files, turns backslashes into forward slashes
- **Unicode-safe string handling**: text is cut by characters instead of bytes (this prevents crashes on Chinese, Japanese, and Korean file names)
- **macOS close-to-hide**: the close button hides the window (app stays running in background), click dock icon to restore, Cmd+Q to quit
- **Windows/Linux close confirmation**: a confirmation dialog before quitting to prevent accidental data loss
- **Tauri v2**: native desktop app on macOS, Windows, Linux
- **GitHub Actions CI/CD**: automated builds for macOS (Apple Silicon), Windows (.msi), Linux (.deb / .AppImage)

### 19. Other Additions

- **i18n** (translation support): English and Chinese interface (react-i18next)
- **Settings persistence**: LLM provider, API key, model, context size, language saved via Tauri Store
- **Obsidian config**: an auto-generated `.obsidian/` directory with recommended settings
- **Markdown rendering**: GFM tables with borders, proper code blocks, wikilink processing in chat and preview
- **Multi-provider LLM support**: OpenAI, Anthropic, Google, Ollama, and Custom, each with its own streaming and headers
- **Configurable LLM timeout**: adjust request timeouts for slow local models and long-running operations
- **Configurable Firecrawl**: optional API key and custom Base URL for hosted or self-hosted services
- **Collapsible file sidebar**: collapse Knowledge/Files navigation while preserving its state
- **Project maintenance**: ZIP export/import for migration and deterministic `wiki/index.md` rebuilding
- **dataVersion signaling**: the graph and the interface automatically refresh when wiki content changes

### 20. Background worker, librarians, and plugins

Long-running work runs in a separate background program (a Node.js worker) that the app starts and watches over. That keeps the app window quick to respond, even while hundreds of sources are being processed.

- Every automatic page change passes through a write gate. It checks that the page did not change in the meantime, records who wrote each change in `.llm-wiki/changes/`, and protects owned sections (`<!-- owner:section:start -->` to `<!-- owner:section:end -->`). Pages with `<!-- llm-wiki:no-agents -->` or `protected_from` in their frontmatter are left alone, and your own edits inside an owned section are kept.
- Built-in librarians keep lists correct without sending whole pages through a language model. The list builder writes `wiki/lists/sources-inventory.md`, `wiki/lists/open-items.md`, `wiki/lists/pages-by-type.md`, and weekly and monthly activity lists. The source-list linker adds dated links back to the sources on topic and person pages. The people-name resolver links names, initials, and email addresses to person pages. When several people share a name, it looks at who usually works with whom and on what, asks a small model only when that is not enough, and puts the cases it is still unsure about on the **People** tab of the Review page. Your answers there are saved in `.llm-wiki/people-rules.json` and used from then on.
- After pages change, the app also updates the search index for them, lists the most linked pages first in `wiki/index.md`, and checks changed overview pages for problems.
- Plugins bring in sources from other tools or look after wiki pages. See [Plugins](#plugins-bring-in-your-own-sources) below and the [plugin guide](docs/plugins/README.md).

### 21. Activities and when they run

Everything that runs on its own, such as processing sources, the librarians, and each plugin, is an activity. The **Activity** page shows each one as a card with its last result, and small labels (connector, content, librarian, maintenance) let you filter the list.

In **Settings**, under **Activity**, each activity has its own page with its settings and its triggers. A trigger can be a timer (every few seconds up to every few weeks), a calendar time (for example every Monday at 9:00, catching up on a run that was missed while the computer was off), a number of new sources or changed pages, the app starting, or another activity finishing. You can turn any activity off for all projects or for one project only.

Some activities use rule files, such as the people rules or the lint settings. You can edit them inside the app. These files may contain `//` comments that explain each setting, and the app keeps your comments when it updates a file.

### 22. Model roles

Not every task needs the same model. Sorting a hundred emails needs a fast, cheap model, while reviewing a long overview page is worth a slower, smarter one. In **Settings**, under **LLM Models** and then **Model roles**, you set up four roles:

| Role   | Meant for                                              |
| ------ | ------------------------------------------------------ |
| Light  | Fast sorting and short summaries                       |
| Medium | A second look at items the light model is unsure about |
| Heavy  | Deep analysis, such as reviewing overview pages        |
| Vision | Describing images and screenshots                      |

For each role you pick a saved provider, an optional model, and a thinking level (how long the model may reason before it answers). Chat and Ingest each use a role, and a project can choose its own. Plugins ask for a role by name, so they keep working when you switch to a different provider. When a company network gateway blocks a request because it contains HTML, the app tries once more with the HTML removed.

### 23. Sorting incoming sources (triage)

Connectors can bring in a lot of material, and much of it does not belong in a wiki. Before a connector saves an item, a shared triage step looks at it:

1. It hides things that look like passwords, keys, or account numbers.
2. It drops newsletters, automatic notices, and other bulk mail by rules, without asking a model.
3. It checks whether you already decided about a similar item. Your own decisions always count most.
4. It asks the light model, and then the medium model for items that are still unclear.
5. Whatever is still unclear goes to the **Triage** tab on the Review page. There you decide whether it is work, personal, or something to leave out. The app remembers your choice for next time.

Items that matter get a source file of their own. Items that are worth a mention but not a page become one line in a weekly digest file, so the wiki still knows they happened.

It also caches what it already decided, so unchanged items are not sent to a model again. Attachments get the same care: HR and salary files are skipped, Word, Excel, PowerPoint and PDF files are turned into text, spreadsheet exports are tidied, and images are described by the vision model, except small decorations such as logos.

You can keep things out of your wiki on purpose. In **Settings**, under **Activity** and then **Processing sources**, you can edit two files. The exclude list (`.llm-wiki/exclude.txt`) skips senders, titles, or paths you never want imported. The data policy (`.llm-wiki/data-policy.json`) decides which AI providers may see sources and pages marked as restricted. By default, only a model running on your own computer may. This holds for plugins, for ingest, and for chat: ingest stops with a message instead of sending a restricted source, and chat leaves restricted pages out of its search results.

### 24. Other recent additions

- **Start minimized**: in **Settings**, under **General**, the app can start hidden in the system tray.
- **Failed saves show up**: if saving the review list, a chat, or a setting fails, the Activity panel says so instead of losing the change without a word.
- **Code quality checks**: the repository has quick, standard, and full check levels with tests, linters, and checks for error handlers that hide errors. See [scripts/quality/README.md](scripts/quality/README.md).
- **Weekly hub page review**: once a week the heavy model reads the project, organization, and person pages that changed, and puts old open actions, conflicting facts, or wrong names on the Review page.

## Plugins: bring in your own sources

LLM Wiki builds its pages from the sources you give it. But much of what you know is not in neat documents. It is spread over email, chat messages, meeting notes, task trackers, and folders on your computer. Plugins are small programs that bring that material into your wiki, or keep the wiki tidy, without you copying anything by hand.

There are two main kinds of plugins:

- **Connectors** read from another place, such as Outlook, Microsoft Teams, Azure DevOps, a folder of documents, or a Git code repository. They turn what they find into source files in your wiki. LLM Wiki then reads those files and writes wiki pages from them, the same way it does for a PDF you import yourself.
- **Librarians** look after the pages that are already there. For example, one builds a page that lists every tag, and another suggests links between pages that talk about the same thing.

You turn plugins on and set them up in **Settings**, under **Activity**. Each setting has a short hover explanation that says what it does and what happens if you leave it alone. A plugin can run when you press a button, on a timer (for example every hour), at a set time of day, or right after something else happens, such as new sources being processed. The **Activity** page shows what each plugin did and whether it needs your attention, for example because a folder is not chosen yet.

Plugins are kept on a short leash. A plugin lists in advance what it is allowed to do, such as reading pages or adding sources. It never writes to your wiki folder directly. Every change goes through the app, which keeps a record of who changed what, will not overwrite a page that you changed in the meantime, and leaves alone any page marked as off limits. Passwords and keys that a plugin needs are kept in your computer's password store, not in plain text files.

These plugins come with the app:

| Plugin                                             | What it does                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Outlook Mail, Meetings and People                  | Reads email threads, calendar meetings, and colleague profiles with photos from the Classic Outlook app on Windows       |
| Teams Chats and Teams People                       | Reads chats, channels, meeting chats, and colleague profiles from Microsoft Teams, or from an exported folder            |
| Azure DevOps                                       | Reads features, stories, and tasks, and keeps a list of open work                                                        |
| Documents                                          | Imports documents from folders and groups different versions of the same file                                            |
| Folder importer, Git repositories, AI chat exports | Import plain files, summaries of recent code changes, and saved conversations with AI chat tools                         |
| Meeting notes (Python)                             | Imports meeting notes from folders and keeps a meeting list page. It doubles as an example of a plugin written in Python |
| Tag index, Semantic linker, Reading stats          | Librarians that build a tag list, suggest related pages, and count words and reading time                                |

### Write your own plugin

You can write a plugin in TypeScript, C#, or Python. Each language has a small library (an SDK) that handles the talking to the app for you, so your code only has to say what to read and what to write. The three libraries use the same names. Reading a page is `ctx.wiki.read(path)` in TypeScript and Python, and `context.Wiki.ReadAsync(path)` in C#. A test checks that the three libraries stay in step, so a guide written for one language also helps in the others.

Start with the [plugin guide](docs/plugins/README.md). It walks you through:

- [the `plugin.json` file](docs/plugins/manifest-and-hooks.md), which names your plugin, lists what it may do, and sets when it runs
- [the SDKs for TypeScript, C#, and Python](docs/plugins/sdks-and-libraries.md), with a small example in each language
- [everything a plugin can ask the app to do](docs/plugins/host-apis.md)
- [settings screens and hover explanations](docs/plugins/settings-ui-and-tags.md)
- [rules that keep plugins safe and reliable](docs/plugins/architecture-and-robustness.md), such as how to stop cleanly when the user presses Stop

The working plugins in [examples/plugins](examples/plugins/README.md) are a good place to copy from. If you can read and write lines of text in a language, you can also write a plugin without any SDK. [reading-stats-python](examples/plugins/reading-stats-python/worker.py) shows how.

## Tech Stack

| Layer      | Technology                                                                   |
| ---------- | ---------------------------------------------------------------------------- |
| Desktop    | Tauri v2 (Rust backend)                                                      |
| Frontend   | React 19 + TypeScript + Vite                                                 |
| UI         | shadcn/ui + Tailwind CSS v4                                                  |
| Editor     | Milkdown (ProseMirror-based WYSIWYG)                                         |
| Graph      | sigma.js + graphology + ForceAtlas2                                          |
| Search     | Tokenized search + graph relevance + optional vector (LanceDB)               |
| Vector DB  | LanceDB (Rust, embedded, optional)                                           |
| Documents  | pdf-extract + MinerU Cloud/Local + docx-rs + calamine + EPUB/MOBI extraction |
| i18n       | react-i18next                                                                |
| State      | Zustand                                                                      |
| LLM        | Streaming fetch (OpenAI, Anthropic, Google, Ollama, Custom)                  |
| Web Search | Tavily, SerpApi, SearXNG JSON API                                            |

## Installation

### Pre-built Binaries

Download from [Releases](https://github.com/nashsu/llm_wiki/releases):

- **macOS**: `.dmg` (Apple Silicon)
- **Windows**: `.msi`
- **Linux**: `.deb` / `.AppImage`

### Build from Source

```bash
# Prerequisites: Node.js 22, Rust 1.94+, protoc
#   macOS:  brew install protobuf
#   Linux:  sudo apt install protobuf-compiler
#   Windows: choco install protoc
git clone https://github.com/thijse/llm_wiki.git
cd llm_wiki
npm install
npm --prefix mcp-server ci && npm run mcp:build   # mcp-server/dist is bundled as a Tauri resource
npm run build:worker   # the background worker; the app does not start background work without it
npm run build:plugins  # builds the bundled plugins (the C# ones need the .NET 10 SDK on Windows)
npm run tauri dev      # Development
npm run build:fast     # Local build without an installer (output in src-tauri/target/fast/)
npm run tauri build    # Production build with installer
```

If you want to change the code, read [CONTRIBUTING.md](CONTRIBUTING.md) first.

### Chrome Extension

1. Open `chrome://extensions`
2. Enable "Developer mode"
3. Click "Load unpacked"
4. Select the `extension/` directory
5. Clip the current page with `Alt+Shift+L` (`Command+Shift+L` on macOS). Customize it at `chrome://extensions/shortcuts`.

## Quick Start

1. Launch the app, then create a new project (choose a template)
2. Go to **Settings** and configure your LLM provider (API key and model)
3. Optional: configure **Web Search** providers and source folder auto-watch in Settings
4. Optional: turn on plugins in **Settings**, under **Activity**, to bring in mail, chats, or folders from other tools
5. Go to **Sources** and import documents (PDF, DOCX, MD, etc.)
6. Watch the **Activity Panel** while the LLM builds wiki pages automatically
7. Use **Chat** to query your knowledge base
8. Browse the **Knowledge Graph** to see connections
9. Check **Review** for items needing your attention, including the People and Triage tabs
10. Run **Lint** periodically to maintain wiki health

## Local HTTP API + MCP Server + AI Agent Skill

LLM Wiki ships a built-in local HTTP API at `http://127.0.0.1:19828` (protected by a token and reachable only from `127.0.0.1`, your own computer). Other tools can use it to query your wiki, including AI agents like **Claude Code**, **Codex**, or any script that can make HTTP requests:

- `GET /api/v1/health`: server status (no auth)
- `GET /api/v1/projects`: list projects
- `GET /api/v1/projects/{id}/files` / `files/content`: read files and content
- `GET /api/v1/projects/{id}/reviews?status=unresolved`: export Review tab items for wiki maintenance (`status`: `unresolved`, `resolved`, or `all`; optional `type` and `limit`)
- `PATCH /api/v1/projects/{id}/reviews/{reviewId}`: update one Review item (JSON body `{ "resolved": true, "action": "label" }`; `resolved` defaults to true, pass false to reopen)
- `POST /api/v1/projects/{id}/reviews/resolve`: bulk-resolve Review items (JSON body `{ "ids": [...], "action": "label" }`), returns `{ resolved, notFound, count }`; the Review tab's Refresh button re-reads the result from disk
- `POST /api/v1/projects/{id}/search`: retrieval supporting `hybrid`, `exact`, `bm25`, `fuzzy`, `phonetic`, and `vector` methods, plus optional `types`, `folders`, `dateFrom`, and `dateTo` filters
- `POST /api/v1/projects/{id}/chat`: backend Agent chat endpoint for wiki/source/web/AnyTXT retrieval. JSON requests remain non-streaming by default; send `"stream": true` or `Accept: text/event-stream` for SSE events (`meta`, incremental `agent`, then `done`, `cancelled`, or `error`). The terminal `done` frame contains the complete aggregate response, so clients should not render both message deltas and the final message as separate answers. `mode: "deep"` broadens evidence collection, while the full Deep Research workspace remains available in the desktop UI
- `GET /api/v1/projects/{id}/graph`: wikilinks graph; supports `q`, `nodeType`, `limit` (max 1000), `offset`, and `edgeScope=page|filtered`, and returns `totalCount` / `hasMore` for large projects
- `POST /api/v1/projects/{id}/sources/rescan`: trigger a backend rescan
- `POST /api/v1/projects/{id}/pages/embed`: index one externally created or updated `wiki/*.md` page without rebuilding the whole vector database
- `POST /api/v1/projects/{id}/pages/write`: create or update a `wiki/*.md` page through the write gate with optional optimistic `baseVersion` check
- `GET /api/v1/projects/{id}/runs`: list recent activity runs and statistics from the background worker
- `POST /api/v1/projects/{id}/librarians/run`: run a built-in librarian (`list-builder`, `source-list-linker`, `people-name-resolver`, or `all`)
- `POST /api/v1/projects/{id}/plugins/run`: run an installed plugin by `pluginId`
- `POST /api/v1/projects/{id}/sources/submit`: add or update source documents from an outside program
- Retries are safe on `plugins/run`, `librarians/run` and `sources/submit`: send an `Idempotency-Key` header (or an `idempotencyKey` field), and a retry with the same key within a day returns the first result (with `"repeated": true`) instead of doing the work twice
- `GET /api/v1/projects/{id}/ingest/status`: ingest queue counts, paused state, and up to 100 unfinished tasks (`omittedTasks` counts the rest)
- `POST /api/v1/projects/{id}/ingest/pause`, `…/ingest/resume`, `…/ingest/retry-failed`: control the ingest queue

Enable the API, generate a token, and choose whether local access without a token is allowed in **Settings**, under **API + MCP**.

For MCP-compatible clients, LLM Wiki also includes a local MCP server in `mcp-server/`. After you build it with `npm run mcp:build`, the **API + MCP** page in **Settings** shows a copyable MCP client configuration with the correct local path for your machine. The MCP tools call the same API surface, so agent clients can list projects, read files, export unresolved Review items, run hybrid search, inspect the graph, trigger source rescans, check, pause, resume, or retry the ingest queue, and call the same Rust backend Agent chat endpoint without custom HTTP glue code.

### Plug your AI agent in with one command

A ready-made **agent skill** for LLM Wiki lives in its own repo. Install it into Claude Code / Codex / any skills-compatible runtime:

```bash
npx skills add https://github.com/nashsu/llm_wiki_skill.git --skill llm-wiki
```

After install, the agent can answer prompts like "what does my LLM Wiki say about X", "search my 知识库 for Y", "show the neighborhood of node Z in my wiki graph", and "rescan my wiki sources" by talking to the app running on your computer. By default it only reads, and it cites wiki page paths so you can verify in-app.

- **Skill repo**: [https://github.com/nashsu/llm_wiki_skill](https://github.com/nashsu/llm_wiki_skill)
- **Trigger discipline**: it intentionally does **not** trigger on generic "search my notes" / "check my Obsidian / Notion / Logseq". It triggers only when you explicitly name LLM Wiki / `my wiki` / `知识库`.

## Project Structure

```
my-wiki/
├── purpose.md              # Goals, key questions, research scope
├── schema.md               # Wiki structure rules, page types
├── raw/
│   ├── sources/            # Uploaded documents (immutable)
│   └── assets/             # Local images
├── wiki/
│   ├── index.md            # Content catalog
│   ├── log.md              # Operation history
│   ├── overview.md         # Global summary (auto-updated)
│   ├── lists/              # Generated inventories and open-item lists
│   ├── entities/           # People, organizations, products
│   ├── concepts/           # Theories, methods, techniques
│   ├── sources/            # Source summaries
│   ├── queries/            # Saved chat answers + research
│   ├── synthesis/          # Cross-source analysis
│   └── comparisons/        # Side-by-side comparisons
├── .obsidian/              # Obsidian vault config (auto-generated)
└── .llm-wiki/              # App config, chat history, review items, change records, run log
```

## License

This project is licensed under the **GNU General Public License v3.0**. See [LICENSE](LICENSE) for details.
