import assert from "node:assert/strict"
import { test } from "node:test"
import { LlmWikiApiClient, normalizeBaseUrl } from "../src/api-client.js"

test("normalizeBaseUrl trims trailing slashes and falls back to localhost", () => {
  assert.equal(normalizeBaseUrl("http://127.0.0.1:19828///"), "http://127.0.0.1:19828")
  assert.equal(normalizeBaseUrl(""), "http://127.0.0.1:19828")
})

test("projects sends bearer token and parses current project", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({
      ok: true,
      projects: [{ id: "p1", name: "Demo", path: "/tmp/demo", current: true }],
      currentProject: { id: "p1", name: "Demo", path: "/tmp/demo", current: true },
    }), { status: 200 })
  }

  const client = new LlmWikiApiClient({
    baseUrl: "http://localhost:19828/",
    token: "secret",
    fetchImpl,
  })
  const result = await client.projects()

  assert.equal(calls[0]?.url, "http://localhost:19828/api/v1/projects")
  assert.equal((calls[0]?.init?.headers as Record<string, string>).Authorization, "Bearer secret")
  assert.equal(result.currentProject?.id, "p1")
  assert.equal(result.projects[0]?.current, true)
})

test("health does not send authorization", async () => {
  const calls: Array<RequestInit | undefined> = []
  const fetchImpl = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push(init)
    return new Response(JSON.stringify({ ok: true, status: "running" }), { status: 200 })
  }

  const client = new LlmWikiApiClient({ token: "secret", fetchImpl })
  await client.health()

  assert.equal((calls[0]?.headers as Record<string, string> | undefined)?.Authorization, undefined)
})

test("work-starting calls send a repeat-safe key as the Idempotency-Key header", async () => {
  const keys: Array<string | undefined> = []
  const fetchImpl = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    keys.push((init?.headers as Record<string, string>)["Idempotency-Key"])
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const client = new LlmWikiApiClient({ fetchImpl })
  await client.runPlugin("current", "tagger", { repeatKey: " k1 " })
  await client.runLibrarians("current", "all", "k2")
  await client.submitSources("current", { client: "mail", records: [] }, "k3")
  await client.runPlugin("current", "tagger")
  assert.deepEqual(keys, ["k1", "k2", "k3", undefined])
})

test("search posts JSON body to current project", async () => {
  let body = ""
  const fetchImpl = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    body = String(init?.body ?? "")
    return new Response(JSON.stringify({
      ok: true,
      mode: "hybrid",
      tokenHits: 2,
      vectorHits: 1,
      results: [{ path: "wiki/a.md", title: "A", snippet: "hit", score: 0.5, vectorScore: 0.9 }],
    }), { status: 200 })
  }

  const client = new LlmWikiApiClient({ fetchImpl })
  const results = await client.search("current", "query", { topK: 3, includeContent: true })

  assert.deepEqual(JSON.parse(body), { query: "query", topK: 3, includeContent: true })
  assert.equal(results.mode, "hybrid")
  assert.equal(results.tokenHits, 2)
  assert.equal(results.vectorHits, 1)
  assert.equal(results.results[0]?.vectorScore, 0.9)
})

test("embedPage posts a project-relative wiki path", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(String(input), "http://127.0.0.1:19828/api/v1/projects/project-a/pages/embed")
    assert.equal(init?.method, "POST")
    assert.deepEqual(JSON.parse(String(init?.body)), { path: "wiki/ideas/page.md", force: true })
    return new Response(JSON.stringify({
      ok: true,
      result: {
        path: "wiki/ideas/page.md",
        pageId: "page",
        revision: "sha256:abc",
        chunks: 2,
        vectorsWritten: 2,
        status: "indexed",
      },
    }), { status: 200, headers: { "Content-Type": "application/json" } })
  }
  const client = new LlmWikiApiClient({ fetchImpl })
  assert.deepEqual(await client.embedPage("wiki/ideas/page.md", "project-a", true), {
    path: "wiki/ideas/page.md",
    pageId: "page",
    revision: "sha256:abc",
    chunks: 2,
    vectorsWritten: 2,
    status: "indexed",
  })
})

test("embedPage rejects malformed success payloads", async () => {
  const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
    ok: true,
    result: {
      path: "wiki/page.md",
      pageId: "page",
      revision: "sha256:abc",
      chunks: "2",
      vectorsWritten: 2,
      status: "indexed",
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } })
  const client = new LlmWikiApiClient({ fetchImpl })

  await assert.rejects(
    () => client.embedPage("wiki/page.md"),
    /page embedding result\.chunks: expected finite number/,
  )
})

test("writePage posts exact content and requires verified persistence", async () => {
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(String(input), "http://127.0.0.1:19828/api/v1/projects/project%20a/pages/write")
    assert.equal(init?.method, "POST")
    assert.deepEqual(JSON.parse(String(init?.body)), {
      path: "wiki/ops/page.md",
      content: "# Exact\n",
      allowOverwrite: true,
    })
    return new Response(JSON.stringify({
      ok: true,
      result: {
        path: "wiki/ops/page.md",
        bytes: 8,
        allowOverwrite: true,
        verified: true,
        existedBefore: true,
      },
    }), { status: 200 })
  }
  const client = new LlmWikiApiClient({ fetchImpl })

  assert.deepEqual(await client.writePage("wiki/ops/page.md", "# Exact\n", "project a", true), {
    path: "wiki/ops/page.md",
    bytes: 8,
    allowOverwrite: true,
    verified: true,
    existedBefore: true,
  })
})

test("writePage sends the reason, the version read and the client name", async () => {
  let body: Record<string, unknown> = {}
  const client = new LlmWikiApiClient({
    fetchImpl: async (_input, init) => {
      body = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ ok: true, result: { path: "wiki/a.md", bytes: 1, verified: true } }), { status: 200 })
    },
  })
  await client.writePage("wiki/a.md", "x", "current", true, { reason: "Fix date", baseVersion: "v1", client: "claude" })
  assert.deepEqual(body, { path: "wiki/a.md", content: "x", allowOverwrite: true, reason: "Fix date", baseVersion: "v1", client: "claude" })
  await client.writePage("wiki/a.md", "x")
  assert.deepEqual(body, { path: "wiki/a.md", content: "x", allowOverwrite: false })
})

test("fileContent returns the page version and the note about recent changes", async () => {
  const client = new LlmWikiApiClient({
    fetchImpl: async (input) => {
      assert.equal(String(input), "http://127.0.0.1:19828/api/v1/projects/p/files/content?path=wiki%2Fa.md")
      return new Response(JSON.stringify({ ok: true, path: "wiki/a.md", content: "# A", version: "v9", recentChanges: "Recent changes..." }), { status: 200 })
    },
  })
  assert.deepEqual(await client.fileContent("p", "wiki/a.md"), {
    path: "wiki/a.md",
    content: "# A",
    version: "v9",
    recentChanges: "Recent changes...",
  })
  const empty = new LlmWikiApiClient({
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, content: "", recentChanges: "" }), { status: 200 }),
  })
  assert.equal((await empty.fileContent("p", "wiki/b.md")).recentChanges, undefined)
})

test("applyProposal posts to the review's apply route", async () => {
  const calls: Array<{ url: string; method?: string }> = []
  const client = new LlmWikiApiClient({
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), method: init?.method })
      return new Response(JSON.stringify({ ok: true, applied: true }), { status: 200 })
    },
  })
  await client.applyProposal("p", "review/1")
  assert.deepEqual(calls, [{ url: "http://127.0.0.1:19828/api/v1/projects/p/reviews/review%2F1/apply", method: "POST" }])
})

test("writePage rejects an unverified success response", async () => {
  const client = new LlmWikiApiClient({
    fetchImpl: async () => new Response(JSON.stringify({
      ok: true,
      result: { path: "wiki/page.md", bytes: 1, verified: false },
    }), { status: 200 }),
  })

  await assert.rejects(
    () => client.writePage("wiki/page.md", "x"),
    /verified: expected true/,
  )
})

test("chat posts agent request and parses references", async () => {
  let url = ""
  let body = ""
  const fetchImpl = async (requestUrl: string | URL | Request, init?: RequestInit): Promise<Response> => {
    url = String(requestUrl)
    body = String(init?.body ?? "")
    return new Response(JSON.stringify({
      ok: true,
      projectId: "p1",
      sessionId: "s1",
      mode: "standard",
      message: { role: "assistant", content: "answer" },
      references: [{ title: "A", path: "wiki/a.md", kind: "wiki", snippet: "hit", score: 0.5 }],
      toolEvents: [{ tool: "wiki.search", status: "completed", detail: "1 result" }],
      events: [{ type: "toolEnd", tool: "wiki.search" }],
      usage: { promptChars: 100, completionChars: 6, referenceCount: 1, toolEventCount: 1 },
    }), { status: 200 })
  }

  const client = new LlmWikiApiClient({ baseUrl: "http://localhost:19828", fetchImpl })
  const response = await client.chat("current", "question", {
    sessionId: "s1",
    mode: "standard",
    topK: 4,
    includeContent: true,
    wiki: true,
    web: false,
    anytxt: true,
    skills: ["reviewer"],
  })

  assert.equal(url, "http://localhost:19828/api/v1/projects/current/chat")
  assert.deepEqual(JSON.parse(body), {
    message: "question",
    sessionId: "s1",
    mode: "standard",
    topK: 4,
    includeContent: true,
    tools: { wiki: true, web: false, anytxt: true },
    skills: ["reviewer"],
  })
  assert.equal(response.sessionId, "s1")
  assert.equal(response.message.content, "answer")
  assert.equal(response.references[0]?.path, "wiki/a.md")
  assert.equal(response.toolEvents[0]?.tool, "wiki.search")
  assert.equal(response.events[0]?.type, "toolEnd")
  assert.equal(response.usage?.promptChars, 100)
})

test("cancelChat posts to the chat cancellation endpoint", async () => {
  let url = ""
  let method = ""
  const fetchImpl = async (requestUrl: string | URL | Request, init?: RequestInit): Promise<Response> => {
    url = String(requestUrl)
    method = String(init?.method ?? "")
    return new Response(JSON.stringify({
      ok: true,
      sessionId: "s1",
      cancelled: true,
    }), { status: 200 })
  }

  const client = new LlmWikiApiClient({ baseUrl: "http://localhost:19828", fetchImpl })
  const response = await client.cancelChat("current", "s1")

  assert.equal(url, "http://localhost:19828/api/v1/projects/current/chat/s1/cancel")
  assert.equal(method, "POST")
  assert.deepEqual(response, { sessionId: "s1", cancelled: true })
})

test("graph parses nodeType from API graph nodes", async () => {
  const fetchImpl = async (): Promise<Response> => (
    new Response(JSON.stringify({
      ok: true,
      nodes: [{ id: "n1", label: "Node", nodeType: "concept", path: "wiki/concepts/n1.md", linkCount: 4 }],
      edges: [{ source: "n1", target: "n2", weight: 0.75 }],
    }), { status: 200 })
  )

  const client = new LlmWikiApiClient({ fetchImpl })
  const graph = await client.graph("current")

  assert.equal(graph.nodes[0]?.type, "concept")
  assert.equal(graph.nodes[0]?.linkCount, 4)
  assert.equal(graph.edges[0]?.weight, 0.75)
})

test("graph forwards pagination and exposes page metadata", async () => {
  let requestedUrl = ""
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    requestedUrl = String(input)
    return new Response(JSON.stringify({
      ok: true,
      nodes: [],
      edges: [],
      offset: 200,
      limit: 200,
      totalCount: 450,
      hasMore: true,
    }), { status: 200 })
  }
  const client = new LlmWikiApiClient({ fetchImpl })
  const graph = await client.graph("current", { limit: 200, offset: 200, edgeScope: "filtered" })
  assert.match(requestedUrl, /limit=200/)
  assert.match(requestedUrl, /offset=200/)
  assert.match(requestedUrl, /edgeScope=filtered/)
  assert.equal(graph.totalCount, 450)
  assert.equal(graph.offset, 200)
  assert.equal(graph.limit, 200)
  assert.equal(graph.hasMore, true)
})

test("files exposes truncated flag", async () => {
  const fetchImpl = async (): Promise<Response> => (
    new Response(JSON.stringify({
      ok: true,
      files: [{ name: "index.md", path: "wiki/index.md", isDir: false }],
      truncated: true,
    }), { status: 200 })
  )

  const client = new LlmWikiApiClient({ fetchImpl })
  const files = await client.files("current")

  assert.equal(files.truncated, true)
  assert.equal(files.files[0]?.path, "wiki/index.md")
})

test("reviews requests unresolved review items with filters", async () => {
  const calls: string[] = []
  const fetchImpl = async (url: string | URL | Request): Promise<Response> => {
    calls.push(String(url))
    return new Response(JSON.stringify({
      ok: true,
      projectId: "p1",
      status: "unresolved",
      count: 1,
      reviews: [{
        id: "r1",
        type: "missing-page",
        title: "Missing page: Attention",
        description: "Add the Attention page",
        options: [],
        resolved: false,
        createdAt: 1,
      }],
    }), { status: 200 })
  }

  const client = new LlmWikiApiClient({ baseUrl: "http://localhost:19828", fetchImpl })
  const result = await client.reviews("current", {
    status: "unresolved",
    type: "missing-page",
    limit: 5,
  })

  assert.equal(calls[0], "http://localhost:19828/api/v1/projects/current/reviews?status=unresolved&type=missing-page&limit=5")
  assert.equal(result.status, "unresolved")
  assert.equal(result.count, 1)
  assert.equal(result.reviews[0]?.id, "r1")
  assert.equal(result.reviews[0]?.resolved, false)
})

test("network failures include desktop app hint", async () => {
  const fetchImpl = async (): Promise<Response> => {
    throw new Error("ECONNREFUSED")
  }

  const client = new LlmWikiApiClient({ fetchImpl })
  await assert.rejects(() => client.projects(), /Is the desktop app running\? ECONNREFUSED/)
})

test("non-JSON responses include status and body preview", async () => {
  const fetchImpl = async (): Promise<Response> => (
    new Response("not json", { status: 502, statusText: "Bad Gateway" })
  )

  const client = new LlmWikiApiClient({ fetchImpl })
  await assert.rejects(() => client.projects(), /non-JSON response \(502\): not json/)
})

test("API errors include status and server message", async () => {
  const fetchImpl = async (): Promise<Response> => (
    new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), { status: 401 })
  )

  const client = new LlmWikiApiClient({ fetchImpl })
  await assert.rejects(() => client.projects(), /LLM Wiki API 401: Unauthorized/)
})

// ── Ingest control tests ─────────────────────────────────────────────────

test("ingestStatus sends GET and parses summary + tasks", async () => {
  const calls: Array<{ url: string; method?: string }> = []
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), method: init?.method })
    return new Response(JSON.stringify({
      ok: true,
      action: "status",
      projectId: "p1",
      result: {
        summary: {
          pending: 2,
          processing: 1,
          failed: 3,
          cancelled: 0,
          completed: 5,
          total: 11,
          paused: false,
          blockedOnLlmConfig: true,
          persistenceError: "disk full",
        },
        tasks: [
          { id: "t1", sourcePath: "raw/sources/a.pdf", folderContext: "papers", status: "processing", error: null, retryCount: 0, addedAt: 1700000000 },
          { id: "t2", sourcePath: "raw/sources/b.md", folderContext: "", status: "failed", error: "LLM error", retryCount: 3, addedAt: 1700000001 },
          { id: "t3", sourcePath: "raw/sources/c.md", status: "queued-later" },
        ],
        omittedTasks: 7,
      },
    }), { status: 200 })
  }

  const client = new LlmWikiApiClient({ fetchImpl })
  const status = await client.ingestStatus("p1")

  assert.equal(calls[0]?.url, "http://127.0.0.1:19828/api/v1/projects/p1/ingest/status")
  assert.equal(calls[0]?.method, "GET")
  assert.equal(status.summary.pending, 2)
  assert.equal(status.summary.processing, 1)
  assert.equal(status.summary.failed, 3)
  assert.equal(status.summary.paused, false)
  assert.equal(status.summary.blockedOnLlmConfig, true)
  assert.equal(status.summary.persistenceError, "disk full")
  assert.equal(status.tasks.length, 3)
  assert.equal(status.tasks[0]?.status, "processing")
  assert.equal(status.tasks[1]?.error, "LLM error")
  assert.equal(status.tasks[1]?.retryCount, 3)
  assert.equal(status.tasks[2]?.status, "queued-later")
  assert.equal(status.tasks[2]?.folderContext, "")
  assert.equal(status.tasks[2]?.error, null)
  assert.equal(status.omittedTasks, 7)
})

test("ingestStatus defaults missing summary flags and omitted count", async () => {
  const fetchImpl = async (): Promise<Response> => new Response(JSON.stringify({
    ok: true,
    result: { summary: { pending: 1 } },
  }), { status: 200 })

  const status = await new LlmWikiApiClient({ fetchImpl }).ingestStatus("p1")

  assert.equal(status.summary.failed, 0)
  assert.equal(status.summary.paused, false)
  assert.equal(status.summary.blockedOnLlmConfig, false)
  assert.equal(status.summary.persistenceError, null)
  assert.deepEqual(status.tasks, [])
  assert.equal(status.omittedTasks, 0)
})

const CONTROL_SUMMARY = { pending: 2, processing: 0, failed: 0, cancelled: 0, completed: 3, total: 5, paused: true }

for (const [action, result] of [
  ["pause", { paused: true }],
  ["resume", { resumed: false }],
  ["retry-failed", { requeued: 3 }],
] as const) {
  test(`ingestControl ${action} posts to its route and parses the summary`, async () => {
    const calls: Array<{ url: string; method?: string }> = []
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push({ url: String(url), method: init?.method })
      return new Response(JSON.stringify({
        ok: true,
        action,
        projectId: "p1",
        result: { ...result, summary: CONTROL_SUMMARY },
      }), { status: 200 })
    }

    const response = await new LlmWikiApiClient({ fetchImpl }).ingestControl(action, "p 1")

    assert.equal(calls[0]?.url, `http://127.0.0.1:19828/api/v1/projects/p%201/ingest/${action}`)
    assert.equal(calls[0]?.method, "POST")
    assert.equal(response.action, action)
    assert.equal(response.projectId, "p1")
    assert.deepEqual({ ...response.result, summary: undefined }, { ...result, summary: undefined })
    assert.equal(response.summary.pending, 2)
    assert.equal(response.summary.paused, true)
  })
}

test("ingestControl rejects a response without a summary", async () => {
  const fetchImpl = async (): Promise<Response> => new Response(JSON.stringify({
    ok: true,
    result: { paused: true },
  }), { status: 200 })

  await assert.rejects(() => new LlmWikiApiClient({ fetchImpl }).ingestControl("pause", "p1"), /ingest summary/)
})

test("ingest calls surface the app's project mismatch error", async () => {
  const fetchImpl = async (): Promise<Response> => new Response(JSON.stringify({
    ok: false,
    error: "Ingest only runs for the project open in the desktop app; open this project first.",
  }), { status: 409 })

  await assert.rejects(
    () => new LlmWikiApiClient({ fetchImpl }).ingestStatus("p2"),
    /LLM Wiki API 409: Ingest only runs for the project open in the desktop app/,
  )
})

test("content and run routes use the right method, path and body", async () => {
  const calls: Array<{ url: string; method?: string; body?: unknown }> = []
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    })
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })
  }
  const client = new LlmWikiApiClient({ fetchImpl })
  const base = "http://127.0.0.1:19828/api/v1/projects/p"

  await client.pageLinks("p", "wiki/a b.md")
  await client.pageChanges("p", "wiki/a.md", 5)
  await client.readiness("p", ["wiki/a.md"])
  await client.submitChanges("p", { client: "agent", changes: [{ path: "wiki/a.md", reason: "r" }], defaultMode: "propose" })
  await client.submitSources("p", { client: "agent", records: [{ id: "1", title: "T", content: "C" }] })
  await client.sourceStatus("p", "agent", "1")
  await client.runs("p")
  await client.runLibrarians("p")
  await client.runPlugin("p", "tag-index", { dryRun: true })
  await client.resolveReviews("p", ["r1"], "accept")
  await client.dismissReview("p", "r/2")

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url.replace(base, "")}`),
    [
      "GET /pages/links?path=wiki%2Fa+b.md",
      "GET /pages/changes?path=wiki%2Fa.md&limit=5",
      "POST /pages/readiness",
      "POST /changes",
      "POST /sources/submit",
      "GET /sources/status?client=agent&path=1",
      "GET /runs",
      "POST /librarians/run",
      "POST /plugins/run",
      "POST /reviews/resolve",
      "DELETE /reviews/r%2F2",
    ],
  )
  assert.deepEqual(calls[3]?.body, {
    client: "agent",
    changes: [{ path: "wiki/a.md", reason: "r" }],
    defaultMode: "propose",
  })
  assert.deepEqual(calls[8]?.body, { pluginId: "tag-index", trigger: "mcp", dryRun: true })
  assert.deepEqual(calls[9]?.body, { ids: ["r1"], action: "accept" })
})
