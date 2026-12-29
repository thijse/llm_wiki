import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { currentWriteAuthor, setWriteContextStore, type WriteAuthor } from "@/commands/write-context"
import { submitChangeset } from "@/lib/change-service"
import { contentVersionHex } from "@/lib/platform-services"
import type { NewReviewItem } from "@/lib/review-items"
import { createRunStops } from "@/lib/runs"
import { installWorkflowPorts } from "@/ports"
import { createWorkerPorts } from "@/worker/ports"
import { createReviewService } from "@/worker/review-service"
import { AutomationEngine, hasActivityCycle } from "./automation"
import { parsePluginManifest, type PluginSubscriptionSpec } from "./manifest"

const diskFiles = new Map<string, string>()
const changeLog = new Map<
  string,
  Array<{ time: string; path: string; author: string; action: "create" | "update" | "delete"; version?: string }>
>()

vi.mock("@/commands/fs", () => ({
  createDirectory: async () => {},
  readFile: async (p: string) => {
    const val = diskFiles.get(p)
    if (val === undefined) throw new Error(`Missing: ${p}`)
    return val
  },
  writeFile: async (p: string, content: string) => {
    const who = currentWriteAuthor()
    const author = who?.author ?? "user"
    const prevExists = diskFiles.has(p)
    const ver = await contentVersionHex(content)
    const list = changeLog.get(p) ?? []
    // Same rule as the Rust write gate: an automated author may not undo the latest change of another.
    const [latest, previous] = [...list].reverse()
    if (
      author !== "user" && latest && previous &&
      latest.author !== author && previous.version === ver && latest.version !== ver
    ) {
      throw new Error(`Held (re-revert): "${author}" tried to undo a change just made by "${latest.author}"`)
    }
    diskFiles.set(p, content)
    list.push({
      time: new Date().toISOString(),
      path: p.replace(/^\/proj\//, ""),
      author: who?.author ?? "user",
      action: prevExists ? "update" : "create",
      version: ver,
    })
    changeLog.set(p, list)
  },
  deleteFile: async (p: string) => {
    diskFiles.delete(p)
  },
  parseHeldWrite: (err: unknown) => {
    const match = /Held \((re-revert|loop)\): (.+)$/s.exec(err instanceof Error ? err.message : String(err))
    return match ? { kind: match[1], reason: match[2] } : null
  },
}))

function makeSub(overrides: Partial<PluginSubscriptionSpec> = {}): PluginSubscriptionSpec {
  return {
    id: "sub-1",
    events: ["ingest.completed"],
    command: "run",
    pathPrefixes: [],
    ignoreAuthors: [],
    debounceMs: 20,
    minIntervalMs: 0,
    useDecisionStep: false,
    enabledByDefault: true,
    ...overrides,
  }
}

describe("Phase 8 AutomationEngine", () => {
  let engine: AutomationEngine
  let addedReviews: NewReviewItem[] = []

  beforeEach(() => {
    diskFiles.clear()
    changeLog.clear()
    addedReviews = []
    engine = new AutomationEngine()

    let whoNow: WriteAuthor | undefined
    setWriteContextStore({
      run: (who, fn) => {
        const prev = whoNow
        whoNow = who
        try {
          return fn()
        } finally {
          whoNow = prev
        }
      },
      get: () => whoNow,
    })

    const publish = () => {}
    const reviewSvc = createReviewService(publish)
    const worker = createWorkerPorts(
      publish,
      {
        apply: async (_pp, ops) => {
          for (const op of ops) {
            if (op.kind === "add") addedReviews.push(...op.items)
          }
          return { items: [], notFound: [] }
        },
        list: () => reviewSvc.list("/proj"),
      },
      () => {},
      createRunStops(),
    )
    installWorkflowPorts(worker.ports)
  })

  afterEach(() => {
    engine.dispose()
  })

  it("coalesces burst ingest events into one librarian run and emits nothing when unchanged", async () => {
    const runs: Array<{ paths: string[]; trigger: string }> = []
    let downstreamCount = 0

    engine.registerSubscriber({
      targetId: "librarian:list-builder",
      authorId: "librarian:list-builder",
      enabled: true,
      subscriptions: [makeSub({ debounceMs: 25 })],
      execute: async ({ paths, trigger }) => {
        runs.push({ paths, trigger })
        // Simulate second run finding unchanged input -> pagesChanged: 0
        return { pagesChanged: runs.length === 1 ? 1 : 0, changedPaths: ["wiki/lists/open-items.md"] }
      },
    })

    engine.registerSubscriber({
      targetId: "plugin:watcher",
      authorId: "plugin:watcher",
      enabled: true,
      subscriptions: [makeSub({ events: ["pages.changed"], debounceMs: 15 })],
      execute: async () => {
        downstreamCount += 1
        return { pagesChanged: 0 }
      },
    })

    // Three documents finish ingesting right after each other: coalesced into ONE run.
    engine.emit({ type: "ingest.completed", projectPath: "/proj", paths: ["wiki/a.md"], author: "ingest" })
    engine.emit({ type: "ingest.completed", projectPath: "/proj", paths: ["wiki/b.md"], author: "ingest" })
    engine.emit({ type: "ingest.completed", projectPath: "/proj", paths: ["wiki/a.md", "wiki/c.md"], author: "ingest" })

    await new Promise((r) => setTimeout(r, 80))
    expect(runs).toHaveLength(1)
    expect(runs[0]?.paths).toEqual(["wiki/a.md", "wiki/b.md", "wiki/c.md"])
    expect(downstreamCount).toBe(1)

    // Next ingest causes 0 changed pages -> downstream watcher is NOT triggered again.
    engine.emit({ type: "ingest.completed", projectPath: "/proj", paths: ["wiki/d.md"], author: "ingest" })
    await new Promise((r) => setTimeout(r, 80))
    expect(runs).toHaveLength(2)
    expect(downstreamCount).toBe(1)
  })

  it("accumulates events while paused and catches up once on resume, and supports decision step", async () => {
    const seenBatches: string[][] = []
    let shouldIgnore = false

    engine.registerSubscriber({
      targetId: "plugin:digest",
      authorId: "plugin:digest",
      enabled: true,
      subscriptions: [makeSub({ debounceMs: 15, useDecisionStep: true })],
      evaluate: async ({ paths }) => {
        if (shouldIgnore) return { action: "ignore" }
        return { action: "run", input: { count: paths.length } }
      },
      execute: async ({ paths }) => {
        seenBatches.push(paths)
        return { pagesChanged: 0 }
      },
    })

    engine.pause("plugin:digest", "/proj")
    engine.emit({ type: "ingest.completed", projectPath: "/proj", paths: ["wiki/1.md"] })
    engine.emit({ type: "ingest.completed", projectPath: "/proj", paths: ["wiki/2.md"] })
    engine.emit({ type: "ingest.completed", projectPath: "/proj", paths: ["wiki/3.md"] })

    await new Promise((r) => setTimeout(r, 50))
    expect(seenBatches).toHaveLength(0)

    await engine.resume("plugin:digest", "/proj")
    expect(seenBatches).toEqual([["wiki/1.md", "wiki/2.md", "wiki/3.md"]])

    // Decision step returning "ignore" prevents starting a full run.
    shouldIgnore = true
    engine.emit({ type: "ingest.completed", projectPath: "/proj", paths: ["wiki/4.md"] })
    await new Promise((r) => setTimeout(r, 50))
    expect(seenBatches).toHaveLength(1)
  })

  it("logs a deferred run that fails instead of dropping the error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    let decisions = 0
    engine.registerSubscriber({
      targetId: "plugin:later",
      authorId: "plugin:later",
      enabled: true,
      subscriptions: [makeSub({ debounceMs: 5, useDecisionStep: true })],
      evaluate: async () => {
        decisions += 1
        if (decisions === 1) return { action: "defer", delayMs: 10 }
        throw new Error("decision step crashed")
      },
      execute: async () => ({ pagesChanged: 0 }),
    })

    engine.emit({ type: "ingest.completed", projectPath: "/proj", paths: ["wiki/x.md"] })
    await new Promise((r) => setTimeout(r, 120))

    expect(decisions).toBe(2)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("failed deferred run for plugin:later"),
      expect.objectContaining({ message: "decision step crashed" }),
    )
    warn.mockRestore()
  })

  it("settles two librarians with opposing goals into a discussion item instead of flipping back and forth", async () => {
    const pagePath = "/proj/wiki/concepts/summary.md"
    const versionShort = "# Summary\n\nConcise text.\n"
    const versionExpanded = "# Summary\n\nConcise text.\n\nExtra detail added by expander.\n"

    diskFiles.set(pagePath, versionShort)
    changeLog.set(pagePath, [
      {
        time: new Date().toISOString(),
        path: "wiki/concepts/summary.md",
        author: "user",
        action: "create",
        version: await contentVersionHex(versionShort),
      },
    ])

    let expanderRuns = 0
    let compressorRuns = 0

    // Librarian A wants the expanded version.
    engine.registerSubscriber({
      targetId: "plugin:expander",
      authorId: "plugin:expander",
      enabled: true,
      subscriptions: [makeSub({ events: ["ingest.completed", "pages.changed"], debounceMs: 10 })],
      execute: async ({ projectPath }) => {
        expanderRuns += 1
        const receipts = await submitChangeset({
          projectPath,
          author: "plugin:expander",
          changes: [
            {
              path: "wiki/concepts/summary.md",
              content: versionExpanded,
              reason: "Add helpful context paragraph",
            },
          ],
        })
        const written = receipts.filter((r) => r.outcome === "written").length
        return { pagesChanged: written, changedPaths: ["wiki/concepts/summary.md"] }
      },
    })

    // Librarian B wants the concise version (opposing goal!).
    engine.registerSubscriber({
      targetId: "plugin:compressor",
      authorId: "plugin:compressor",
      enabled: true,
      subscriptions: [makeSub({ events: ["pages.changed"], debounceMs: 10 })],
      execute: async ({ projectPath }) => {
        compressorRuns += 1
        const receipts = await submitChangeset({
          projectPath,
          author: "plugin:compressor",
          changes: [
            {
              path: "wiki/concepts/summary.md",
              content: versionShort,
              reason: "Remove extra paragraph to keep summary short",
            },
          ],
        })
        const written = receipts.filter((r) => r.outcome === "written").length
        return { pagesChanged: written, changedPaths: ["wiki/concepts/summary.md"] }
      },
    })

    // Kick off with ingest.completed -> expander writes versionExpanded -> compressor tries to revert to versionShort
    // -> submitChangeset detects re-revert of user/expander history and files a discussion item instead of edit-warring!
    engine.emit({
      type: "ingest.completed",
      projectPath: "/proj",
      paths: ["wiki/concepts/summary.md"],
      author: "ingest",
    })

    await new Promise((r) => setTimeout(r, 150))

    expect(expanderRuns).toBeLessThanOrEqual(2)
    expect(compressorRuns).toBe(1)
    expect(addedReviews.some((r) => r.type === "discussion")).toBe(true)
  })

  it("chains activities via afterActivities in order and stops cycles without looping", async () => {
    const manifest = parsePluginManifest({
      manifestVersion: 1,
      id: "teams-chats",
      name: "Teams Chats",
      version: "0.1.0",
      kinds: ["importer"],
      runtime: { kind: "node", entry: "worker.mjs" },
      subscriptions: [
        {
          id: "after-people",
          afterActivities: ["plugin:teams-people"],
          debounceMs: 10,
        },
      ],
    })
    expect(manifest.subscriptions?.[0]?.events).toEqual(["activity.completed"])
    expect(manifest.subscriptions?.[0]?.afterActivities).toEqual(["plugin:teams-people"])

    const order: string[] = []
    engine.registerSubscriber({
      targetId: "plugin:teams-chats",
      authorId: "plugin:teams-chats",
      enabled: true,
      subscriptions: manifest.subscriptions ?? [],
      execute: async ({ trigger }) => {
        order.push(`teams-chats(${trigger})`)
        return { pagesChanged: 0 }
      },
    })
    engine.registerSubscriber({
      targetId: "people-name-resolver",
      authorId: "librarian:people-name-resolver",
      enabled: true,
      subscriptions: [
        makeSub({
          events: ["activity.completed"],
          afterActivities: ["plugin:teams-chats"],
          debounceMs: 10,
        }),
      ],
      execute: async ({ trigger }) => {
        order.push(`people-name-resolver(${trigger})`)
        return { pagesChanged: 0 }
      },
    })
    // Register a cyclic subscriber pointing back to teams-people -> visitedActivities blocks re-entry!
    engine.registerSubscriber({
      targetId: "plugin:teams-people",
      authorId: "plugin:teams-people",
      enabled: true,
      subscriptions: [
        makeSub({
          events: ["activity.completed"],
          afterActivities: ["people-name-resolver"],
          debounceMs: 10,
        }),
      ],
      execute: async ({ trigger }) => {
        order.push(`teams-people(${trigger})`)
        return { pagesChanged: 0 }
      },
    })

    expect(
      hasActivityCycle(
        "plugin:teams-people",
        ["people-name-resolver"],
        new Map([
          ["plugin:teams-chats", ["plugin:teams-people"]],
          ["people-name-resolver", ["plugin:teams-chats"]],
        ]),
      ),
    ).toBe(true)

    engine.emit({
      type: "activity.completed",
      projectPath: "/proj",
      activity: "plugin:teams-people",
      author: "plugin:teams-people",
      visitedActivities: ["plugin:teams-people"],
    })

    await new Promise((r) => setTimeout(r, 120))
    expect(order).toEqual([
      "teams-chats(after:plugin:teams-people)",
      "people-name-resolver(after:plugin:teams-chats)",
    ])
  })
})
