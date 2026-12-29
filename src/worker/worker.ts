/**
 * Sets up the background worker, the Node process that does long-running work such as ingest,
 * imports and plugins. It connects the worker to the Rust core over a JSON-RPC channel, installs
 * the worker's platform host and workflow ports, and registers all worker services.
 *
 * It also checks at start-up that the app and the worker use the same protocol version, and
 * takes the settings the app window sends.
 */
import { setHost } from "@/commands/host"
import { setWriteContextStore, type WriteAuthor } from "@/commands/write-context"
import { AsyncLocalStorage } from "node:async_hooks"
import { installWorkflowPorts, type WorkflowSettings } from "@/ports"
import { pauseQueue } from "@/lib/ingest-queue"
import { createLineSplitter } from "@/rpc/lines"
import { isRecord, recordParam } from "@/rpc/params"
import { PROTOCOL_VERSION, RpcError, RpcErrorCode, RpcPeer } from "@/rpc/peer"
import { registerIngestService } from "./ingest-service"
import { createWorkerPorts } from "./ports"
import { createReviewService, registerReviewService } from "./review-service"
import { createWorkerRunLedger, registerRunService } from "./run-service"
import { registerScheduledImportService } from "./scheduled-import-service"
import { registerFileSyncService } from "./file-sync-service"
import { registerClipService } from "./clip-service"
import { registerDedupService } from "./dedup-service"
import { registerDedupQueueService } from "./dedup-queue-service"
import { registerResearchService } from "./research-service"
import { registerLintService } from "./lint-service"
import { registerLibrarianService } from "./librarian-service"
import { registerEmbeddingService } from "./embedding-service"
import { registerContentService } from "./content-service"
import { registerPluginService } from "./plugin-service"
import { createRunStops } from "@/lib/runs"
import { createRpcHost } from "./rpc-host"

export interface WorkerIo {
  /** Text chunks received from the Rust core. */
  onInput(listener: (chunk: string) => void): void
  onInputEnd(listener: () => void): void
  /** Writes one line (without the newline) to the Rust core. */
  writeLine(line: string): void
  log(level: "info" | "warn" | "error", message: string): void
  exit(code: number): void
}

/** Wires the worker to its channel: platform host, workflow ports and services. */
export function runWorker(io: WorkerIo): RpcPeer {
  const peer = new RpcPeer({
    send: (line) => io.writeLine(line),
    onProtocolError: (message) => io.log("warn", message),
  })
  setHost(createRpcHost(peer))
  // Several runs work at once in the worker; each keeps its own author for the write gate.
  const writeAuthors = new AsyncLocalStorage<WriteAuthor>()
  setWriteContextStore({ run: (who, fn) => writeAuthors.run(who, fn), get: () => writeAuthors.getStore() })
  let onDomainTopic: ((topic: string, payload: unknown) => void) | null = null
  const publish = (topic: string, payload: unknown) => {
    peer.notify("event", { topic, payload })
    onDomainTopic?.(topic, payload)
  }
  const reviewService = createReviewService(publish)
  const runLedger = createWorkerRunLedger(publish)
  const runStops = createRunStops()
  const worker = createWorkerPorts(publish, reviewService, (op) => runLedger.apply(op), runStops)
  installWorkflowPorts(worker.ports)

  peer.handle("initialize", (params) => {
    const { protocolVersion } = (params ?? {}) as { protocolVersion?: number }
    if (protocolVersion !== PROTOCOL_VERSION) {
      throw new RpcError(
        RpcErrorCode.InvalidRequest,
        `Protocol version mismatch: the app speaks ${String(protocolVersion)}, this worker speaks ${PROTOCOL_VERSION}`,
      )
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      workerVersion: __APP_VERSION__,
      nodeVersion: process.version,
      services: ["ingest", "reviews", "runs", "scheduledImport", "fileSync", "clips", "dedup", "dedupQueue", "lint", "research", "librarians", "embedding", "content", "plugins", "automation"],
    }
  })
  peer.onNotification("settings.update", (params) => {
    // Trusted: the snapshot comes from the app window's own stores, relayed by the Rust core.
    const nextSettings = recordParam(params, "settings") as WorkflowSettings
    worker.setSettings(nextSettings)
    if (nextSettings.project?.path) {
      const projectPath = nextSettings.project.path
      automation.notifyProjectOpened(projectPath).catch(() => undefined)
      automation.resumeInterrupted(projectPath).catch((err: unknown) => {
        io.log("warn", `Could not check for interrupted runs: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
  })
  peer.handle("activity.list", () => worker.activityItems())
  registerIngestService(peer, publish)
  registerReviewService(peer, reviewService)
  registerRunService(peer, runLedger, runStops)
  registerScheduledImportService(peer)
  registerFileSyncService(peer)
  registerClipService(peer)
  registerDedupService(peer, publish)
  registerDedupQueueService(peer, publish)
  registerResearchService(peer, worker)
  registerLintService(peer)
  registerLibrarianService(peer)
  registerEmbeddingService(peer, publish)
  registerContentService(peer)
  const automation = registerPluginService(peer, { publish, listRuns: (projectPath) => runLedger.list(projectPath) })
  // Load bundled & installed plugin subscriptions at worker start so after-activity chains are active immediately.
  automation.refreshFromRegistry().catch(() => undefined)
  const completedRunIds = new Set<string>()
  onDomainTopic = (topic, payload) => {
    if (topic === "ingest.drained" && isRecord(payload) && typeof payload.projectPath === "string") {
      const now = Date.now()
      const completedCount = typeof payload.completedCount === "number" && payload.completedCount > 0
        ? payload.completedCount
        : 1
      automation.engine.emit({
        type: "ingest.completed",
        projectPath: payload.projectPath,
        count: completedCount,
        author: "ingest",
        chainDepth: 0,
        at: now,
      })
      automation.engine.emit({
        type: "activity.completed",
        projectPath: payload.projectPath,
        activity: "ingest",
        author: "ingest",
        visitedActivities: ["ingest"],
        chainDepth: 0,
        at: now,
      })
      // Ingest may have created index.md or overview.md; plugins' registered entries belong there too.
      automation.refreshIndexEntries(payload.projectPath).catch((err: unknown) => {
        io.log("warn", `Could not update the index entries of plugins: ${err instanceof Error ? err.message : String(err)}`)
      })
      return
    }
    if (topic === "review.resolved" && isRecord(payload) && typeof payload.projectPath === "string") {
      automation.engine.emit({
        type: "review.resolved",
        projectPath: payload.projectPath,
        author: "user",
        chainDepth: 0,
        at: Date.now(),
      })
      return
    }
    if (topic === "files.changed" && isRecord(payload) && typeof payload.projectPath === "string") {
      const changedPaths = Array.isArray(payload.paths)
        ? payload.paths.filter((x): x is string => typeof x === "string")
        : []
      if (changedPaths.length > 0) {
        const rawSources = changedPaths.filter((p) =>
          p.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase().startsWith("raw/sources/"),
        )
        if (rawSources.length > 0) {
          automation.engine.emit({
            type: "source.accepted",
            projectPath: payload.projectPath,
            paths: rawSources,
            count: rawSources.length,
            chainDepth: 0,
            at: Date.now(),
          })
        }
        const wikiPages = changedPaths.filter((p) => {
          const norm = p.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase()
          return norm.startsWith("wiki/") && norm.endsWith(".md")
        })
        if (wikiPages.length > 0 && !automation.engine.isAnyRunningOnProject(payload.projectPath)) {
          automation.engine.emit({
            type: "pages.changed",
            projectPath: payload.projectPath,
            paths: wikiPages,
            count: wikiPages.length,
            chainDepth: 0,
            at: Date.now(),
          })
        }
      }
      return
    }
    if (topic === "runs.changed" && isRecord(payload) && isRecord(payload.run)) {
      const r = payload.run
      const runId = typeof r.id === "string" ? r.id : ""
      const activity = typeof r.activity === "string" ? r.activity : ""
      const projectPath = typeof r.projectPath === "string" ? r.projectPath : ""
      const state = typeof r.state === "string" ? r.state : ""
      const trigger = typeof r.trigger === "string" ? r.trigger : ""
      if (
        !runId ||
        !activity ||
        !projectPath ||
        state !== "done" ||
        activity === "ingest" ||
        trigger === "preview" ||
        completedRunIds.has(runId)
      ) {
        return
      }
      completedRunIds.add(runId)
      if (completedRunIds.size > 500) {
        const oldest = completedRunIds.values().next().value
        if (oldest) completedRunIds.delete(oldest)
      }
      if (!automation.engine.isRunningViaAutomation(activity, projectPath)) {
        const now = Date.now()
        automation.engine.recordExternalRun(activity, projectPath, now)
        automation.engine.emit({
          type: "activity.completed",
          projectPath,
          activity,
          author: activity,
          runId,
          visitedActivities: [activity],
          chainDepth: 0,
          at: now,
        })
      }
    }
  }
  peer.handle("shutdown", async () => {
    try {
      automation.engine.dispose()
      await automation.flushState()
      await pauseQueue()
      await runLedger.flush()
    } finally {
      setTimeout(() => io.exit(0), 0)
    }
  })

  io.onInput(createLineSplitter((line) => peer.receive(line), {
    onOversize: (length) => io.log("error", `Dropped a message of ${length} characters: longer than the limit`),
  }))
  io.onInputEnd(() => {
    peer.close("the app closed the channel")
    io.exit(0)
  })
  return peer
}
