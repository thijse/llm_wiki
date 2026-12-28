// Workflow code under test reaches the in-process queue, as in the worker; tests mock "@/lib/ingest-queue".
import { beforeEach } from "vitest"
import { installWorkflowPorts, type IngestQueuePort } from "@/ports"

const inProcessQueue: IngestQueuePort = {
  enqueueBatch: async (...args) => (await import("@/lib/ingest-queue")).enqueueBatch(...args),
  enqueueInactiveProjectBatch: async (...args) => (await import("@/lib/ingest-queue")).enqueueInactiveProjectBatch(...args),
  discardTasksForSources: async (...args) => (await import("@/lib/ingest-queue")).discardTasksForSources(...args),
  discardInactiveProjectTasksForSources: async (...args) =>
    (await import("@/lib/ingest-queue")).discardInactiveProjectTasksForSources(...args),
}

beforeEach(() => {
  const installed = globalThis.__llmWikiWorkflowPorts
  if (installed && installed.ingestQueue !== inProcessQueue) installWorkflowPorts({ ...installed, ingestQueue: inProcessQueue })
})
