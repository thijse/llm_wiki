/**
 * End to end, without Tauri: builds the worker bundle, starts it as a child process, plays the
 * Rust core over its stdin/stdout with a file system in a temp folder, and lets it ingest a
 * source against a local fake model server.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createLineSplitter } from "@/rpc/lines"
import { PROTOCOL_VERSION, RpcPeer } from "@/rpc/peer"
import { createTempProject, realFs } from "@/test-helpers/fs-temp"
import { ingestScenarios } from "@/test-helpers/scenarios/ingest-scenarios"
import { useWikiStore } from "@/stores/wiki-store"
import type { WorkflowSettings } from "@/ports"

const ROOT = path.resolve(__dirname, "../..")
const scenario = ingestScenarios.find((s) => s.name === "basic-new-source")!

interface WorkerEvent {
  topic: string
  payload: unknown
}

let bundle = ""
let buildDir = ""
let clipChecks = 0
/** The author the worker sent with each write (see the write gate). */
const writeAuthors: Array<string | undefined> = []
const writeWho: Array<{ path: string; author?: string; activity?: string; run?: string }> = []

beforeAll(async () => {
  buildDir = await fs.mkdtemp(path.join(os.tmpdir(), "llmwiki-worker-build-"))
  execFileSync(process.execPath, [path.join(ROOT, "scripts/build-worker.mjs"), "--out", buildDir], { cwd: ROOT, stdio: "pipe" })
  bundle = path.join(buildDir, "worker.mjs")
}, 60_000)

afterAll(async () => {
  await fs.rm(buildDir, { recursive: true, force: true })
})

/** The Rust commands ingest uses, implemented on node:fs like the Rust core does it. */
async function fakeCommand(
  command: string,
  args: Record<string, unknown>,
  unsupported: string[],
  store: Record<string, unknown>,
): Promise<unknown> {
  const p = typeof args.path === "string" ? args.path : ""
  switch (command) {
    case "read_file":
    case "preprocess_file":
      if (!(await realFs.fileExists(p))) throw new Error(`File does not exist: '${p}'`)
      return realFs.readFile(p)
    case "write_file": {
      const who = args.who as { author?: string; activity?: string; run?: string } | undefined
      writeAuthors.push(who?.author)
      writeWho.push({ path: p, author: who?.author, activity: who?.activity, run: who?.run })
      return realFs.writeFile(p, String(args.contents))
    }
    case "get_recent_changes":
      return { records: [], note: "" }
    case "write_file_atomic":
      writeAuthors.push((args.who as { author?: string } | undefined)?.author)
      return realFs.writeFileAtomic(p, String(args.contents))
    case "list_directory":
      return realFs.listDirectory(p)
    case "file_exists":
      return realFs.fileExists(p)
    case "create_directory":
      return realFs.createDirectory(p)
    case "delete_file":
      return realFs.deleteFile(p)
    case "copy_file":
      return realFs.copyFile(String(args.source), String(args.destination))
    case "get_file_modified_time":
      return realFs.getFileModifiedTime(p)
    case "get_file_size":
      return realFs.getFileSize(p)
    case "get_file_md5":
      return createHash("md5").update(await fs.readFile(p)).digest("hex")
    case "find_related_wiki_pages":
      return []
    case "store_get":
      return store[String(args.key)] ?? null
    case "start_project_file_watcher":
      return { queue: { version: 1, tasks: [] }, changedTasks: [] }
    case "stop_project_file_watcher":
      return null
    case "take_pending_clips":
      clipChecks += 1
      return []
    case "plugin_data_dir":
      return path.join(buildDir, "plugins")
    case "plugin_bundled_dir":
      return null
    default:
      unsupported.push(command)
      throw new Error(`Fake Rust core: unsupported command ${command}`)
  }
}

function startFakeModel(responses: string[]) {
  const requests: string[] = []
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (chunk: Buffer) => (body += chunk.toString()))
    req.on("end", () => {
      requests.push(`${req.method} ${req.url}`)
      const content = responses.shift() ?? ""
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
      res.end("data: [DONE]\n\n")
    })
  })
  return new Promise<{ url: string; requests: string[]; close: () => void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      resolve({ url: `http://127.0.0.1:${port}/v1`, requests, close: () => server.close() })
    })
  })
}

function startWorker() {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [bundle], { stdio: ["pipe", "pipe", "pipe"] })
  const peer = new RpcPeer({ send: (line) => child.stdin.write(`${line}\n`) })
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", createLineSplitter((line) => peer.receive(line)))
  let stderr = ""
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)))
  return { child, peer, exited, stderr: () => stderr }
}

function waitFor(events: WorkerEvent[], match: (e: WorkerEvent) => boolean, timeoutMs: number, describeLast: () => string) {
  return new Promise<WorkerEvent>((resolve, reject) => {
    const started = Date.now()
    const poll = () => {
      const hit = events.find(match)
      if (hit) return resolve(hit)
      if (Date.now() - started > timeoutMs) return reject(new Error(`Timed out waiting for an event. ${describeLast()}`))
      setTimeout(poll, 25)
    }
    poll()
  })
}

describe("background worker (built bundle, child process)", () => {
  it("answers initialize and refuses another protocol version", async () => {
    const worker = startWorker()
    await expect(worker.peer.request("initialize", { protocolVersion: PROTOCOL_VERSION })).resolves.toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      services: ["ingest", "reviews", "runs", "scheduledImport", "fileSync", "clips", "dedup", "dedupQueue", "lint", "research", "librarians", "embedding", "content", "plugins", "automation"],
    })
    await expect(worker.peer.request("initialize", { protocolVersion: 999 })).rejects.toThrow(/Protocol version mismatch/)
    worker.child.stdin.end()
    await expect(worker.exited).resolves.toBe(0)
  }, 20_000)

  it("ingests a source through the Rust core's commands and reports progress as events", async () => {
    const project = await createTempProject("worker-e2e")
    const model = await startFakeModel([scenario.analysisResponse, scenario.generationResponse])
    const worker = startWorker()
    const events: WorkerEvent[] = []
    const unsupported: string[] = []
    try {
      for (const [rel, content] of Object.entries(scenario.initialWiki)) {
        await realFs.writeFile(`${project.path}/${rel}`, content)
      }
      await realFs.writeFile(`${project.path}/${scenario.source.path}`, scenario.source.content)
      // Entries registered earlier (by a plugin that is gone, and by another owner) are refreshed after ingest.
      await realFs.writeFile(`${project.path}/wiki/overviews/models.md`, "# Models\n")
      await realFs.writeFile(`${project.path}/wiki/overviews/old.md`, "# Old\n")
      await realFs.writeFile(
        `${project.path}/.llm-wiki/index-entries.json`,
        JSON.stringify({
          "maintenance:test": [{ path: "wiki/overviews/models.md", title: "Models", priority: 80 }],
          "plugin:uninstalled": [{ path: "wiki/overviews/old.md", title: "Old", priority: 80 }],
        }),
      )

      const store = {
        projectRegistry: { "project-1": { id: "project-1", path: project.path, name: "E2E", lastOpened: 0 } },
      }
      worker.peer.onNotification("event", (params) => events.push(params as WorkerEvent))
      worker.peer.handle("host.invoke", (params) => {
        const { command, args } = params as { command: string; args: Record<string, unknown> }
        return fakeCommand(command, args, unsupported, store)
      })
      await worker.peer.request("initialize", { protocolVersion: PROTOCOL_VERSION })

      const base = useWikiStore.getState()
      const settings: WorkflowSettings = {
        project: { id: "project-1", name: "E2E", path: project.path } as WorkflowSettings["project"],
        llmConfig: { ...base.llmConfig, provider: "custom", customEndpoint: model.url, model: "fake-model", apiKey: "" },
        providerConfigs: base.providerConfigs,
        taskModelRouting: base.taskModelRouting,
        projectLlmOverride: base.projectLlmOverride,
        customLlmPresets: base.customLlmPresets,
        embeddingConfig: { ...base.embeddingConfig, enabled: false },
        multimodalConfig: { ...base.multimodalConfig, enabled: false },
        mineruConfig: base.mineruConfig,
        outputLanguage: base.outputLanguage,
        sourceWatchConfig: base.sourceWatchConfig,
        proxyConfig: base.proxyConfig,
        searchApiConfig: base.searchApiConfig,
      }
      worker.peer.notify("settings.update", { settings })

      await worker.peer.request("ingest.restoreQueue", { args: ["project-1", project.path] })
      await worker.peer.request("ingest.enqueueIngest", { args: ["project-1", scenario.source.path] })

      const describeState = () =>
        `Model requests: ${model.requests.length}. Unsupported commands: ${unsupported.join(", ") || "none"}. ` +
        `Last events: ${events.slice(-3).map((e) => e.topic).join(", ")}. ` +
        `Last queue: ${JSON.stringify([...events].reverse().find((e) => e.topic === "ingest.queue")?.payload).slice(0, 800)}. ` +
        `Worker log: ${worker.stderr().slice(-1500)}`
      await waitFor(events, (e) => e.topic === "ingest.drained", 30_000, describeState)

      for (const written of scenario.expected.writtenPaths) {
        await expect(realFs.fileExists(`${project.path}/${written}`), `${written} was not written`).resolves.toBe(true)
      }
      expect(model.requests.length).toBeGreaterThanOrEqual(2)
      // Import writes are named "ingest" for the write gate, with the Activity and the id of the ingest run.
      expect(writeAuthors).toContain("ingest")
      const ingestWrites = writeWho.filter((w) => w.author === "ingest")
      expect(ingestWrites.every((w) => w.activity === "ingest" && typeof w.run === "string" && w.run.length > 0)).toBe(true)
      await vi.waitFor(async () => {
        const index = await realFs.readFile(`${project.path}/wiki/index.md`)
        expect(index).toContain("[[overviews/models]] — Models")
        expect(index).not.toContain("overviews/old")
      }, { timeout: 5_000 })
      expect(writeWho.some((w) => w.author === "maintenance:index-entries" && w.path.endsWith("wiki/index.md"))).toBe(true)
      expect(events.some((e) => e.topic === "activity.upsert" && (e.payload as { item: { status: string } }).item.status === "done")).toBe(true)
      expect(events.some((e) => e.topic === "files.changed")).toBe(true)
      const queueEvent = await waitFor(events, (e) => e.topic === "ingest.queue", 5_000, describeState)
      expect(queueEvent.payload).toMatchObject({ projectId: "project-1" })

      // The ingest is recorded as a run, published and listed.
      const runEvent = await waitFor(
        events,
        (e) => e.topic === "runs.changed" && (e.payload as { run: { state: string } }).run.state === "done",
        5_000,
        describeState,
      )
      expect(runEvent.payload).toMatchObject({ run: { activity: "ingest", stats: { pages: expect.any(Number) } } })
      const listed = await worker.peer.request<{ activity: string }[]>("runs.list", { projectPath: project.path })
      expect(listed.map((run) => run.activity)).toContain("ingest")
      await expect(worker.peer.request("runs.stop", { id: "run-unknown" })).resolves.toBe(false)

      // The worker owns review.json: two changes in a row both end up in the file.
      type Applied = { items: { id: string; title: string; resolved: boolean; resolvedAction?: string }[]; notFound: string[] }
      const added = await worker.peer.request<Applied>("reviews.apply", {
        projectPath: project.path,
        ops: [{ kind: "add", items: [{ type: "confirm", title: "Check the dates", description: "", options: [] }] }],
      })
      const id = added.items.find((item) => item.title === "Check the dates")!.id
      const resolved = await worker.peer.request<Applied>("reviews.apply", {
        projectPath: project.path,
        ops: [{ kind: "resolve", ids: [id, "review-missing"], action: "Checked" }],
      })
      expect(resolved.notFound).toEqual(["review-missing"])
      const onDisk = JSON.parse(await realFs.readFile(`${project.path}/.llm-wiki/review.json`)) as Applied["items"]
      expect(onDisk.find((item) => item.id === id)).toMatchObject({ resolved: true, resolvedAction: "Checked" })
      expect(events.filter((e) => e.topic === "reviews.changed").length).toBeGreaterThanOrEqual(2)
      await expect(worker.peer.request("reviews.apply", { projectPath: project.path, ops: [{ kind: "explode" }] }))
        .rejects.toThrow(/unknown kind/)

      // The watched folder runs in the worker: a scan copies a new file in and records the scan.
      const inbox = await createTempProject("worker-inbox")
      try {
        await realFs.writeFile(`${inbox.path}/note.md`, "# A note from the watched folder\n")
        await expect(
          worker.peer.request("scheduledImport.scan", {
            project: { id: "project-1", name: "E2E", path: project.path },
            importPath: inbox.path,
          }),
        ).resolves.toEqual({ heldRemovals: 0 })
        await expect(realFs.fileExists(`${project.path}/raw/sources/scheduled-import/note.md`)).resolves.toBe(true)
        await waitFor(events, (e) => e.topic === "scheduledImport.scanned", 5_000, describeState)
        await waitFor(
          events,
          (e) => e.topic === "runs.changed" && (e.payload as { run: { activity: string; state: string } }).run.activity === "scheduled-import" &&
            (e.payload as { run: { state: string } }).run.state === "done",
          5_000,
          describeState,
        )
      } finally {
        await inbox.cleanup()
      }

      // Change detection runs in the worker: it asks for the file watcher's events and reacts to them.
      const listening: string[] = []
      worker.peer.onNotification("host.listen", (params) => listening.push((params as { event: string }).event))
      await worker.peer.request("fileSync.start", { project: { id: "project-1", name: "E2E", path: project.path } })
      await vi.waitFor(() => expect(listening).toEqual(expect.arrayContaining(["file-sync://queue-updated", "file-sync://changed"])))
      const task = {
        id: "change-1", projectId: "project-1", path: "wiki/notes.md", kind: "modified", status: "pending",
        createdAt: 1, updatedAt: 1, retryCount: 0, needsRerun: false,
      }
      worker.peer.notify("host.event", { event: "file-sync://queue-updated", payload: { projectId: "project-1", tasks: [task] } })
      await waitFor(
        events,
        (e) => e.topic === "fileSync.state" && ((e.payload as { tasks?: unknown[] }).tasks?.length ?? 0) === 1,
        5_000,
        describeState,
      )
      worker.peer.notify("host.event", { event: "file-sync://changed", payload: { projectId: "project-1", tasks: [task] } })
      await waitFor(
        events,
        (e) => e.topic === "files.changed" && JSON.stringify((e.payload as { paths?: string[] }).paths) === '["wiki/notes.md"]',
        5_000,
        describeState,
      )
      await worker.peer.request("fileSync.stop")

      // Clip pickup asks the Rust core for waiting clips every few seconds.
      await worker.peer.request("clips.start")
      await vi.waitFor(() => expect(clipChecks).toBeGreaterThan(0), { timeout: 5_000 })
      await worker.peer.request("clips.stop")
      expect(unsupported).toEqual([])

      await worker.peer.request("shutdown")
      await expect(worker.exited).resolves.toBe(0)
      await expect(realFs.fileExists(`${project.path}/.llm-wiki/runs.json`)).resolves.toBe(true)
    } finally {
      worker.child.kill()
      model.close()
      await project.cleanup()
    }
  }, 60_000)
})
