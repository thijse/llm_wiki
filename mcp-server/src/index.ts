#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js"
import {
  LlmWikiApiClient,
  type ApiFileNode,
  type ApiGraphNode,
  type ApiReviewItem,
  type ApiReviewsResponse,
  type ApiChatResponse,
  type ApiSearchResult,
  type ApiProject,
} from "./api-client.js"
import {
  INGEST_CONTROL_TOOLS,
  MAX_LISTED_INGEST_TASKS,
  PROJECT_ONLY_SCHEMA,
  formatIngestControl,
  formatIngestStatus,
} from "./ingest-format.js"
import { VERSION } from "./version.js"
import { McpProjectBinding, withActiveProject } from "./project-binding.js"

const DEFAULT_PROJECT_ID = "current"
const PROJECT_ID_PROPERTY = { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." }
const CLIENT_PROPERTY = {
  type: "string",
  description: "Short name of your tool (letters, digits, - _ .). The app records your changes as api:<client>. Defaults to mcp.",
}
const IDEMPOTENCY_KEY_PROPERTY = {
  type: "string",
  description: "Optional. Send the same key when you retry (for example after a timeout): the app returns the first result instead of doing the work twice. Kept for a day.",
}
const MAX_TEXT_BYTES = 120_000
const MAX_WRITE_PAGE_BYTES = 2 * 1024 * 1024

const client = new LlmWikiApiClient()
const projectBinding = new McpProjectBinding()

const server = new Server(
  { name: "llm-wiki", version: VERSION },
  { capabilities: { tools: {} } },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "llm_wiki_status",
      description: "Check whether the LLM Wiki desktop local API is reachable and list the current project.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_projects",
      description: "List known LLM Wiki projects. The response includes currentProject when the desktop app has an active project.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_set_project",
      description: "Pin this MCP process session to one LLM Wiki project. Once pinned, project tools cannot access another project until this tool changes the binding.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Project UUID, exact filesystem path, or 'current'." },
        },
        required: ["project_id"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_files",
      description: "List files from a project using the desktop app's API permissions. project_id may be a UUID, filesystem path, or 'current'.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." },
          root: { type: "string", enum: ["wiki", "sources", "all"], description: "Tree root to list. Defaults to wiki." },
          recursive: { type: "boolean", description: "Whether to list recursively. Defaults to true." },
          max_files: { type: "number", description: "Maximum files returned by the local API. Max 10000." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_read_file",
      description: "Read a text file from a project through the desktop app API. Only public project paths such as wiki/ and raw/sources/ are allowed by the API.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." },
          path: { type: "string", description: "Project-relative file path, for example wiki/index.md." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_reviews",
      description: "List Review tab items from a project. Defaults to unresolved items so agent clients can help manage pending wiki review work.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." },
          status: { type: "string", enum: ["unresolved", "resolved", "all"], description: "Review status filter. Defaults to unresolved." },
          type: { type: "string", description: "Optional Review item type filter, for example missing-page, duplicate, contradiction, confirm, or suggestion." },
          limit: { type: "number", description: "Maximum review items returned. The local API clamps to its configured maximum." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_search",
      description: "Search a project using selectable retrieval methods (hybrid, exact, bm25, fuzzy, phonetic, vector) and optional filters.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." },
          query: { type: "string", description: "Search query." },
          top_k: { type: "number", description: "Maximum results. The local API clamps to its configured maximum." },
          include_content: { type: "boolean", description: "Include full page content in results when supported by the API." },
          method: { type: "string", enum: ["hybrid", "exact", "bm25", "fuzzy", "phonetic", "vector"], description: "Search method. Defaults to hybrid." },
          types: { type: "array", items: { type: "string" }, description: "Optional frontmatter type filter, for example ['person']." },
          folders: { type: "array", items: { type: "string" }, description: "Optional wiki folder prefixes, for example ['people']." },
          date_from: { type: "string", description: "Optional inclusive start date (YYYY-MM-DD)." },
          date_to: { type: "string", description: "Optional inclusive end date (YYYY-MM-DD)." },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_chat",
      description: "Ask the LLM Wiki backend Agent a question about a project. This initial backend Agent uses the desktop API's shared retrieval service and returns references.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." },
          message: { type: "string", description: "User message or question." },
          session_id: { type: "string", description: "Optional caller-managed session id." },
          mode: { type: "string", enum: ["fast", "standard", "deep", "local_first"], description: "Agent mode. Defaults to standard." },
          top_k: { type: "number", description: "Maximum wiki references to retrieve. The API clamps to its configured maximum." },
          include_content: { type: "boolean", description: "Include full page content in retrieval when supported by the API. Defaults to false." },
          wiki: { type: "boolean", description: "Enable wiki retrieval. Defaults to true." },
          web: { type: "boolean", description: "Enable backend web.search when the Agent router decides external search is useful. Defaults to false." },
          anytxt: { type: "boolean", description: "Enable backend anytxt.search for source/local-file questions when AnyTXT is configured. Defaults to false." },
          skills: {
            type: "array",
            items: { type: "string" },
            description: "Optional project skills to inject from .llm-wiki/skills.",
          },
        },
        required: ["message"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_graph",
      description: "Query the project knowledge graph through the desktop app API.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." },
          q: { type: "string", description: "Optional text filter." },
          node_type: { type: "string", description: "Optional node type filter." },
          limit: { type: "number", description: "Maximum nodes. The local API clamps to its configured maximum." },
          offset: { type: "number", minimum: 0, description: "Zero-based node offset." },
          edge_scope: { type: "string", enum: ["page", "filtered"], description: "Use 'page' for self-contained edges or 'filtered' when merging all pages." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_rescan_sources",
      description: "Trigger the desktop app's source folder rescan for a project, using the user's Source Watch rules.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_embed_page",
      description: "Create or replace the vector index for one existing Markdown page under a project's wiki/ directory.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." },
          path: { type: "string", description: "Project-relative Markdown path, for example wiki/ideas/example.md." },
          force: { type: "boolean", description: "Force rebuilding vectors even when the page content and embedding configuration are unchanged." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_write_page",
      description: "Create or explicitly overwrite one Markdown page under wiki/. Success is returned only after byte-for-byte persistence verification.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." },
          path: { type: "string", description: "Canonical project-relative Markdown path under wiki/." },
          content: { type: "string", description: "Exact UTF-8 page content to persist." },
          allow_overwrite: { type: "boolean", description: "Defaults to false. Must be true to replace an existing page." },
          reason: { type: "string", description: "Why this change is made, in one sentence. Shown in the page history and to other authors." },
          base_version: { type: "string", description: "The version from llm_wiki_read_file. The write is refused if the page changed since you read it." },
          client: CLIENT_PROPERTY,
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_page_links",
      description: "The link neighbourhood of one wiki page: pages it links to, pages that link to it, and links to pages that do not exist.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          path: { type: "string", description: "Project-relative Markdown page path under wiki/." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_page_changes",
      description: "Who changed one wiki page, when, and why (newest first). Read this before editing a page so you don't undo another author's recent work.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          path: { type: "string", description: "Project-relative Markdown page path under wiki/." },
          limit: { type: "number", description: "Maximum records. Defaults to 20, at most 200." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_readiness",
      description: "Whether pages are written, linked, and searchable yet.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          paths: { type: "array", items: { type: "string" }, description: "Project-relative page paths." },
        },
        required: ["paths"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_submit_changes",
      description: "Change wiki pages through the app's write gate, or propose a change or open a discussion for the user to decide in the Review tab. Every change needs a reason. Owned sections, protected pages, and re-reverts become discussion items automatically.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          client: CLIENT_PROPERTY,
          default_mode: { type: "string", enum: ["apply", "propose", "discussion"], description: "Mode for changes without their own mode. Defaults to apply." },
          dry_run: { type: "boolean", description: "Only report what would happen." },
          changes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string", description: "Page path under wiki/." },
                action: { type: "string", enum: ["write", "delete"] },
                mode: { type: "string", enum: ["apply", "propose", "discussion"] },
                content: { type: "string", description: "The full new page content for a write." },
                base_version: { type: "string", description: "The version you read (from llm_wiki_read_file); the change is refused if the page changed since." },
                section: { type: "string", description: "Optional owned section the change is about." },
                reason: { type: "string", description: "Why this change is needed. Required." },
                evidence: { type: "array", items: { type: "string" }, description: "Paths of sources or pages that support the change." },
              },
              required: ["path", "reason"],
              additionalProperties: false,
            },
          },
        },
        required: ["changes"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_submit_sources",
      description: "Add or update source documents (for example mails or notes) in raw/sources/. New and changed sources are queued for ingest; unchanged ones are skipped. Each client keeps its own source ids and checkpoint.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          client: CLIENT_PROPERTY,
          records: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Stable id of the source in your system." },
                title: { type: "string" },
                content: { type: "string", description: "Markdown text of the source." },
                date: { type: "string", description: "YYYY-MM-DD." },
                relative_path: { type: "string", description: "Optional path inside raw/sources/." },
                data_class: { type: "string", enum: ["public", "internal", "restricted"] },
                tags: { type: "array", items: { type: "string" } },
                people: { type: "array", items: { type: "string" } },
                projects: { type: "array", items: { type: "string" } },
              },
              required: ["id", "title", "content"],
              additionalProperties: false,
            },
          },
          checkpoint: { type: "string", description: "Your sync position, saved after the records are stored." },
          deleted_ids: { type: "array", items: { type: "string" }, description: "Ids removed upstream since the last call." },
          dry_run: { type: "boolean" },
          idempotency_key: IDEMPOTENCY_KEY_PROPERTY,
        },
        required: ["records"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_source_status",
      description: "Whether a submitted source was accepted, where it is in the ingest queue, and whether it is processed and searchable.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          client: CLIENT_PROPERTY,
          path: { type: "string", description: "Source id you submitted, or a path under raw/sources/." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_runs",
      description: "Recent runs (ingest, librarians, plugins, lint) of a project with their status and log.",
      inputSchema: {
        type: "object",
        properties: { project_id: PROJECT_ID_PROPERTY },
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_run_librarians",
      description: "Run the built-in librarians (wiki maintenance tasks) now. Waits until they finish.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          id: { type: "string", description: "Librarian id, or 'all'. Defaults to all." },
          idempotency_key: IDEMPOTENCY_KEY_PROPERTY,
        },
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_run_plugin",
      description: "Run an installed plugin now. Waits until it finishes.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          plugin_id: { type: "string" },
          command: { type: "string", description: "Optional plugin command." },
          dry_run: { type: "boolean", description: "Only report what the plugin would change." },
          idempotency_key: IDEMPOTENCY_KEY_PROPERTY,
        },
        required: ["plugin_id"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_resolve_reviews",
      description: "Mark Review tab items as resolved.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          ids: { type: "array", items: { type: "string" }, description: "Review item ids." },
          action: { type: "string", description: "Optional label of the chosen option, for example accept." },
        },
        required: ["ids"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_apply_proposal",
      description: "Apply the page change stored in a proposal review item (a 'Proposed write' item). Refused if the page changed since the proposal was made.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          id: { type: "string", description: "Review item id." },
        },
        required: ["id"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_dismiss_review",
      description: "Dismiss one Review tab item without acting on it.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: PROJECT_ID_PROPERTY,
          id: { type: "string", description: "Review item id." },
        },
        required: ["id"],
        additionalProperties: false,
      },
    },
    {
      name: "llm_wiki_ingest_status",
      description: `Ingest queue of the project open in the desktop app: counts, paused state, and up to ${MAX_LISTED_INGEST_TASKS} unfinished tasks.`,
      inputSchema: PROJECT_ONLY_SCHEMA,
    },
    ...Object.entries(INGEST_CONTROL_TOOLS).map(([name, tool]) => ({
      name,
      description: tool.description,
      inputSchema: PROJECT_ONLY_SCHEMA,
    })),
  ],
}))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const args = asObject(request.params.arguments ?? {})
  try {
    switch (request.params.name) {
      case "llm_wiki_status": {
        const [health, projects] = await Promise.all([
          client.health(),
          client.projects().catch(() => ({ projects: [], currentProject: null })),
        ])
        return textResult(JSON.stringify({ ...health, ...projects, sessionProject: projectBinding.project }, null, 2))
      }
      case "llm_wiki_projects": {
        await assertMcpEnabled()
        return textResult(JSON.stringify({ ...(await client.projects()), sessionProject: projectBinding.project }, null, 2))
      }
      case "llm_wiki_set_project": {
        await assertMcpEnabled()
        const requested = stringArg(args.project_id, "project_id")
        const projects = await client.projects()
        let pinned: ApiProject
        try {
          pinned = projectBinding.pin(requested, projects.projects, projects.currentProject)
        } catch (error) {
          throw new McpError(ErrorCode.InvalidParams, scopedErrorMessage(error))
        }
        return textResult(JSON.stringify({ activeProject: pinned, pinned: true }, null, 2))
      }
      case "llm_wiki_files": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        const response = await client.files(scope.id, {
          root: enumArg(args.root, ["wiki", "sources", "all"] as const, "wiki"),
          recursive: boolArg(args.recursive, true),
          maxFiles: numberArg(args.max_files),
        })
        return textResult(withActiveProject(formatFileTree(response.files, response.truncated), scope.project, scope.id))
      }
      case "llm_wiki_read_file": {
        await assertMcpEnabled()
        const relPath = stringArg(args.path, "path")
        const scope = await resolveProjectScope(args)
        const { path, content, version, recentChanges } = await client.fileContent(scope.id, relPath)
        const header = [
          `# ${path}`,
          version ? `Version (pass as base_version when writing): ${version}` : null,
          recentChanges ?? null,
        ].filter(Boolean).join("\n")
        return textResult(withActiveProject(`${header}\n\n${truncateText(content, MAX_TEXT_BYTES)}`, scope.project, scope.id))
      }
      case "llm_wiki_reviews": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        const reviews = await client.reviews(scope.id, {
          status: enumArg(args.status, ["unresolved", "resolved", "all"] as const, "unresolved"),
          type: optionalStringArg(args.type),
          limit: numberArg(args.limit),
        })
        return textResult(withActiveProject(formatReviews(reviews), scope.project, scope.id))
      }
      case "llm_wiki_search": {
        await assertMcpEnabled()
        const query = stringArg(args.query, "query")
        const scope = await resolveProjectScope(args)
        const search = await client.search(scope.id, query, {
          topK: numberArg(args.top_k),
          includeContent: boolArg(args.include_content, false),
          method: optionalStringArg(args.method),
          types: stringArrayArg(args.types),
          folders: stringArrayArg(args.folders),
          dateFrom: optionalStringArg(args.date_from),
          dateTo: optionalStringArg(args.date_to),
        })
        return textResult(withActiveProject(formatSearchResults(query, search), scope.project, scope.id))
      }
      case "llm_wiki_chat": {
        await assertMcpEnabled()
        const message = stringArg(args.message, "message")
        const scope = await resolveProjectScope(args)
        const chat = await client.chat(scope.id, message, {
          sessionId: optionalStringArg(args.session_id),
          mode: enumArg(args.mode, ["fast", "standard", "deep", "local_first"] as const, "standard"),
          topK: numberArg(args.top_k),
          includeContent: boolArg(args.include_content, false),
          wiki: boolArg(args.wiki, true),
          web: boolArg(args.web, false),
          anytxt: boolArg(args.anytxt, false),
          skills: stringArrayArg(args.skills),
          persistSession: optionalStringArg(args.session_id) !== undefined,
        })
        return textResult(withActiveProject(formatChatResponse(chat), scope.project, scope.id))
      }
      case "llm_wiki_graph": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        const graph = await client.graph(scope.id, {
          q: optionalStringArg(args.q),
          nodeType: optionalStringArg(args.node_type),
          limit: numberArg(args.limit),
          offset: numberArg(args.offset),
          edgeScope: optionalStringArg(args.edge_scope)
            ? enumArg(args.edge_scope, ["page", "filtered"] as const, "page")
            : (args.offset !== undefined ? "filtered" : "page"),
        })
        return textResult(withActiveProject(formatGraph(graph), scope.project, scope.id))
      }
      case "llm_wiki_rescan_sources": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        return textResult(withActiveProject(JSON.stringify(await client.rescan(scope.id), null, 2), scope.project, scope.id))
      }
      case "llm_wiki_embed_page": {
        await assertMcpEnabled()
        const path = stringArg(args.path, "path")
        const scope = await resolveProjectScope(args)
        const result = await client.embedPage(path, scope.id, boolArg(args.force, false))
        return textResult(withActiveProject(JSON.stringify(result, null, 2), scope.project, scope.id))
      }
      case "llm_wiki_write_page": {
        await assertMcpEnabled()
        const path = wikiWritePathArg(args.path)
        const content = writeContentArg(args.content)
        const scope = await resolveProjectScope(args)
        const result = await client.writePage(
          path,
          content,
          scope.id,
          boolArg(args.allow_overwrite, false),
          {
            reason: optionalStringArg(args.reason),
            baseVersion: optionalStringArg(args.base_version),
            client: clientArg(args.client),
          },
        )
        return textResult(withActiveProject(JSON.stringify(result, null, 2), scope.project, scope.id))
      }
      case "llm_wiki_page_links": {
        await assertMcpEnabled()
        const path = stringArg(args.path, "path")
        const scope = await resolveProjectScope(args)
        return jsonResult(await client.pageLinks(scope.id, path), scope)
      }
      case "llm_wiki_page_changes": {
        await assertMcpEnabled()
        const path = stringArg(args.path, "path")
        const scope = await resolveProjectScope(args)
        return jsonResult(await client.pageChanges(scope.id, path, numberArg(args.limit)), scope)
      }
      case "llm_wiki_readiness": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        return jsonResult(await client.readiness(scope.id, stringArrayArg(args.paths) ?? []), scope)
      }
      case "llm_wiki_submit_changes": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        const result = await client.submitChanges(scope.id, {
          client: clientArg(args.client),
          changes: objectArrayArg(args.changes, "changes").map(toCamelCaseKeys),
          defaultMode: optionalStringArg(args.default_mode),
          dryRun: boolArg(args.dry_run, false),
        })
        return jsonResult(result, scope)
      }
      case "llm_wiki_submit_sources": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        const result = await client.submitSources(scope.id, {
          client: clientArg(args.client),
          records: objectArrayArg(args.records, "records").map(toCamelCaseKeys),
          checkpoint: optionalStringArg(args.checkpoint),
          deletedIds: stringArrayArg(args.deleted_ids),
          dryRun: boolArg(args.dry_run, false),
        }, optionalStringArg(args.idempotency_key))
        return jsonResult(result, scope)
      }
      case "llm_wiki_source_status": {
        await assertMcpEnabled()
        const path = stringArg(args.path, "path")
        const scope = await resolveProjectScope(args)
        return jsonResult(await client.sourceStatus(scope.id, clientArg(args.client), path), scope)
      }
      case "llm_wiki_runs": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        return jsonResult(await client.runs(scope.id), scope)
      }
      case "llm_wiki_run_librarians": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        const id = optionalStringArg(args.id) ?? "all"
        return jsonResult(await client.runLibrarians(scope.id, id, optionalStringArg(args.idempotency_key)), scope)
      }
      case "llm_wiki_run_plugin": {
        await assertMcpEnabled()
        const pluginId = stringArg(args.plugin_id, "plugin_id")
        const scope = await resolveProjectScope(args)
        const result = await client.runPlugin(scope.id, pluginId, {
          command: optionalStringArg(args.command),
          dryRun: boolArg(args.dry_run, false),
          repeatKey: optionalStringArg(args.idempotency_key),
        })
        return jsonResult(result, scope)
      }
      case "llm_wiki_resolve_reviews": {
        await assertMcpEnabled()
        const ids = stringArrayArg(args.ids) ?? []
        if (ids.length === 0) throw new McpError(ErrorCode.InvalidParams, "ids must be a non-empty array")
        const scope = await resolveProjectScope(args)
        return jsonResult(await client.resolveReviews(scope.id, ids, optionalStringArg(args.action)), scope)
      }
      case "llm_wiki_apply_proposal": {
        await assertMcpEnabled()
        const id = stringArg(args.id, "id")
        const scope = await resolveProjectScope(args)
        return jsonResult(await client.applyProposal(scope.id, id), scope)
      }
      case "llm_wiki_dismiss_review": {
        await assertMcpEnabled()
        const id = stringArg(args.id, "id")
        const scope = await resolveProjectScope(args)
        return jsonResult(await client.dismissReview(scope.id, id), scope)
      }
      case "llm_wiki_ingest_status": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        const status = await client.ingestStatus(scope.id)
        return textResult(withActiveProject(formatIngestStatus(status), scope.project, scope.id))
      }
      case "llm_wiki_ingest_pause":
      case "llm_wiki_ingest_resume":
      case "llm_wiki_ingest_retry_failed": {
        await assertMcpEnabled()
        const scope = await resolveProjectScope(args)
        const { action } = INGEST_CONTROL_TOOLS[request.params.name]
        const response = await client.ingestControl(action, scope.id)
        return textResult(withActiveProject(formatIngestControl(response), scope.project, scope.id))
      }
      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${request.params.name}`)
    }
  } catch (err) {
    if (err instanceof McpError) {
      throw new McpError(err.code, scopedErrorMessage(err.message))
    }
    throw new McpError(
      ErrorCode.InternalError,
      scopedErrorMessage(err),
    )
  }
})

async function assertMcpEnabled(): Promise<void> {
  const health = await client.health()
  if (health.mcpEnabled === false) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      "LLM Wiki MCP access is disabled. Enable Settings -> API + MCP -> Enable MCP access in the desktop app.",
    )
  }
}

function textResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
  }
}

function jsonResult(value: unknown, scope: { id: string; project: ApiProject | null }) {
  const text = truncateText(JSON.stringify(value, null, 2), MAX_TEXT_BYTES)
  return textResult(withActiveProject(text, scope.project, scope.id))
}

/** The author name the app records for this client: `api:<client>`. */
function clientArg(value: unknown): string {
  return optionalStringArg(value)?.trim() || "mcp"
}

function objectArrayArg(value: unknown, name: string): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
    throw new McpError(ErrorCode.InvalidParams, `${name} must be an array of objects`)
  }
  return value as Record<string, unknown>[]
}

/** MCP tool arguments use snake_case; the HTTP API uses camelCase. */
function toCamelCaseKeys(item: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(item).map(([key, value]) => [key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), value]),
  )
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

async function resolveProjectScope(args: Record<string, unknown>): Promise<{ id: string; project: ApiProject | null }> {
  let id: string
  try {
    id = projectBinding.resolve(optionalStringArg(args.project_id) ?? undefined)
  } catch (error) {
    throw new McpError(ErrorCode.InvalidParams, scopedErrorMessage(error))
  }
  if (projectBinding.project) return { id, project: projectBinding.project }
  const projects = await client.projects()
  const project = id === DEFAULT_PROJECT_ID
    ? projects.currentProject
    : projects.projects.find((candidate) => candidate.id === id || candidate.path === id) ?? null
  return { id, project }
}

function scopedErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const project = projectBinding.project
  if (!project || message.includes("[activeProject:")) return message
  return `[activeProject: ${project.name} (${project.id})] ${message}`
}

function stringArg(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new McpError(ErrorCode.InvalidParams, `${name} is required`)
  }
  return value
}

function wikiWritePathArg(value: unknown): string {
  const path = stringArg(value, "path")
  if (Buffer.byteLength(path, "utf8") > 4_096) {
    throw new McpError(ErrorCode.InvalidParams, "path is too large")
  }
  if (path.includes("\\") || path.startsWith("/") || !path.startsWith("wiki/") || !path.endsWith(".md")) {
    throw new McpError(ErrorCode.InvalidParams, "path must be a canonical Markdown path under wiki/")
  }
  const segments = path.split("/")
  if (segments.some((segment) => !segment || segment === "." || segment === ".." || segment.startsWith("."))) {
    throw new McpError(ErrorCode.InvalidParams, "path contains a noncanonical component")
  }
  return path
}

function writeContentArg(value: unknown): string {
  if (typeof value !== "string") {
    throw new McpError(ErrorCode.InvalidParams, "content is required")
  }
  if (Buffer.byteLength(value, "utf8") > MAX_WRITE_PAGE_BYTES) {
    throw new McpError(ErrorCode.InvalidParams, "content is too large")
  }
  return value
}

function optionalStringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

function boolArg(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function numberArg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function enumArg<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && allowed.includes(value as T) ? value as T : fallback
}

function stringArrayArg(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
}

function truncateText(value: string, maxBytes: number): string {
  const bytes = Buffer.byteLength(value, "utf8")
  if (bytes <= maxBytes) return value
  let out = ""
  let used = 0
  for (const ch of value) {
    const size = Buffer.byteLength(ch, "utf8")
    if (used + size > maxBytes) break
    out += ch
    used += size
  }
  return `${out}\n\n[truncated: ${bytes - used} bytes omitted]`
}

function formatFileTree(files: ApiFileNode[], truncated = false): string {
  if (files.length === 0) return "No files found."
  const lines: string[] = truncated
    ? ["[warning] File tree was truncated by the LLM Wiki API maxFiles limit.", ""]
    : []
  const walk = (nodes: ApiFileNode[], depth: number) => {
    for (const node of nodes) {
      const prefix = "  ".repeat(depth)
      lines.push(`${prefix}${node.isDir ? "📁" : "📄"} ${node.path}`)
      if (node.children) walk(node.children, depth + 1)
    }
  }
  walk(files, 0)
  return lines.join("\n")
}

function formatSearchResults(query: string, search: { results: ApiSearchResult[]; mode?: string; tokenHits?: number; vectorHits?: number }): string {
  const { results } = search
  if (results.length === 0) return `No results for "${query}".`
  const meta = [
    search.mode ? `Mode: ${search.mode}` : null,
    typeof search.tokenHits === "number" ? `Token hits: ${search.tokenHits}` : null,
    typeof search.vectorHits === "number" ? `Vector hits: ${search.vectorHits}` : null,
  ].filter(Boolean)
  const lines = [`# Search results for "${query}"`, ...(meta.length > 0 ? [meta.join(" | ")] : []), ""]
  results.forEach((result, index) => {
    lines.push(`## ${index + 1}. ${result.title}`)
    lines.push(`Path: ${result.path}`)
    lines.push(`Score: ${result.score.toFixed(6)}${typeof result.vectorScore === "number" ? ` | Vector score: ${result.vectorScore.toFixed(6)}` : ""}`)
    if (result.matchedBy) lines.push(`Matched by: ${result.matchedBy}`)
    if (result.matchReasons && result.matchReasons.length > 0) {
      lines.push(`Why: ${result.matchReasons.join("; ")}`)
    }
    if (result.snippet) lines.push(`Snippet: ${result.snippet}`)
    if (result.images && result.images.length > 0) {
      lines.push(`Images: ${result.images.map((image) => image.url).join(", ")}`)
    }
    lines.push("")
  })
  return lines.join("\n")
}

function formatChatResponse(chat: ApiChatResponse): string {
  const lines = [
    "# LLM Wiki Agent response",
    "",
    `Session: ${chat.sessionId || "(none)"}`,
    chat.mode ? `Mode: ${chat.mode}` : null,
    chat.projectId ? `Project: ${chat.projectId}` : null,
    chat.usage
      ? `Usage: promptChars=${chat.usage.promptChars ?? 0}, completionChars=${chat.usage.completionChars ?? 0}, references=${chat.usage.referenceCount ?? chat.references.length}`
      : null,
    "",
    chat.message.content || "(empty response)",
    "",
  ].filter((line): line is string => line !== null)

  if (chat.references.length > 0) {
    lines.push("## References")
    chat.references.forEach((reference, index) => {
      lines.push(`${index + 1}. ${reference.title || reference.path}`)
      lines.push(`   Kind: ${reference.kind}`)
      lines.push(`   Path: ${reference.path}`)
      if (typeof reference.score === "number") lines.push(`   Score: ${reference.score.toFixed(6)}`)
      if (reference.snippet) lines.push(`   Snippet: ${reference.snippet}`)
    })
    lines.push("")
  }

  if (chat.toolEvents.length > 0) {
    lines.push("## Tool events")
    chat.toolEvents.forEach((event) => {
      lines.push(`- ${event.tool}: ${event.status}${event.detail ? ` (${event.detail})` : ""}`)
    })
  }

  return lines.join("\n")
}

function formatReviews(response: ApiReviewsResponse): string {
  const { reviews } = response
  if (reviews.length === 0) return `No ${response.status} review items found.`
  const lines = [
    "# Review items",
    "",
    `Status: ${response.status}`,
    `Count: ${response.count}`,
    "",
  ]
  reviews.forEach((review, index) => {
    lines.push(`## ${index + 1}. ${review.title || review.id}`)
    lines.push(`ID: ${review.id}`)
    lines.push(`Type: ${review.type}`)
    lines.push(`Resolved: ${review.resolved ? "yes" : "no"}`)
    if (review.sourcePath) lines.push(`Source: ${review.sourcePath}`)
    if (review.affectedPages && review.affectedPages.length > 0) {
      lines.push(`Affected pages: ${review.affectedPages.join(", ")}`)
    }
    if (review.searchQueries && review.searchQueries.length > 0) {
      lines.push(`Search queries: ${review.searchQueries.join(", ")}`)
    }
    if (review.description) lines.push(`Description: ${review.description}`)
    const optionSummary = formatReviewOptions(review)
    if (optionSummary) lines.push(`Options: ${optionSummary}`)
    lines.push("")
  })
  return lines.join("\n")
}

function formatReviewOptions(review: ApiReviewItem): string {
  if (!review.options || review.options.length === 0) return ""
  return review.options
    .map((option) => option.label ? `${option.label} (${option.action})` : option.action)
    .join(", ")
}

function formatGraph(graph: { nodes: ApiGraphNode[]; edges: Array<{ source: string; target: string; weight?: number }>; offset: number; totalCount: number; hasMore: boolean }): string {
  const { nodes, edges } = graph
  const typeCounts = new Map<string, number>()
  for (const node of nodes) typeCounts.set(node.type, (typeCounts.get(node.type) ?? 0) + 1)
  const lines = [
    "# Knowledge graph",
    "",
    `Nodes: ${nodes.length}`,
    `Edges: ${edges.length}`,
    `Page: offset ${graph.offset}, ${nodes.length} of ${graph.totalCount}${graph.hasMore ? " (more available)" : ""}`,
    "",
    "## Node types",
    ...[...typeCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([type, count]) => `- ${type}: ${count}`),
    "",
    "## Top nodes",
    ...nodes
      .slice()
      .sort((a, b) => (b.linkCount ?? 0) - (a.linkCount ?? 0))
      .slice(0, 30)
      .map((node) => `- ${node.label} (${node.type}, ${node.linkCount ?? 0} links)${node.path ? ` — ${node.path}` : ""}`),
  ]
  return lines.join("\n")
}

async function main(): Promise<void> {
  const transport = new StdioServerTransport()
  await server.connect(transport)
  console.error(`LLM Wiki MCP server v${VERSION} connected to ${process.env.LLM_WIKI_API_BASE_URL ?? "http://127.0.0.1:19828"}`)
}

main().catch((err) => {
  console.error("Failed to start LLM Wiki MCP server:", err)
  process.exit(1)
})
