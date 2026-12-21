import type {
  ApiIngestControlResponse,
  ApiIngestStatusResponse,
  ApiIngestSummary,
  IngestControlAction,
} from "./api-client.js"

/** Matches the desktop app's cap on tasks returned by the status endpoint. */
export const MAX_LISTED_INGEST_TASKS = 100

const OPEN_PROJECT_NOTE = "Only works for the project open in the desktop app."

export const INGEST_CONTROL_TOOLS: Record<string, { action: IngestControlAction; description: string }> = {
  llm_wiki_ingest_pause: {
    action: "pause",
    description: `Pause ingest: aborts the running task (it returns to pending) and starts no new ones. The pause lasts until resume or an app restart. ${OPEN_PROJECT_NOTE}`,
  },
  llm_wiki_ingest_resume: {
    action: "resume",
    description: `Resume ingest after a pause. Reports resumed: no while a queue load or save error blocks ingest; the save is retried, so check status again. ${OPEN_PROJECT_NOTE}`,
  },
  llm_wiki_ingest_retry_failed: {
    action: "retry-failed",
    description: `Move every failed ingest task back to pending and report how many were requeued. ${OPEN_PROJECT_NOTE}`,
  },
}

export const PROJECT_ONLY_SCHEMA = {
  type: "object",
  properties: {
    project_id: { type: "string", description: "Project UUID, project path, or 'current'. Defaults to current." },
  },
  additionalProperties: false,
}

function formatSummary(summary: ApiIngestSummary): string[] {
  const lines = [
    "## Queue summary",
    `- Paused: ${summary.paused ? "yes" : "no"}`,
    `- Pending: ${summary.pending}`,
    `- Processing: ${summary.processing}`,
    `- Failed: ${summary.failed}`,
    `- Cancelled: ${summary.cancelled}`,
    `- Completed (this session): ${summary.completed}`,
  ]
  if (summary.blockedOnLlmConfig) lines.push("- Blocked: no usable ingest model is configured")
  if (summary.persistenceError) lines.push(`- Queue save error: ${summary.persistenceError}`)
  return lines
}

export function formatIngestStatus(status: ApiIngestStatusResponse): string {
  const lines = ["# Ingest pipeline status", "", ...formatSummary(status.summary)]
  if (status.tasks.length > 0) {
    lines.push("", "## Unfinished tasks")
    status.tasks.forEach((task, index) => {
      lines.push(`${index + 1}. [${task.status}] ${task.sourcePath}`)
      if (task.error) lines.push(`   Error: ${task.error}`)
      if (task.retryCount > 0) lines.push(`   Retries: ${task.retryCount}`)
    })
  }
  if (status.omittedTasks > 0) lines.push(`... and ${status.omittedTasks} more`)
  return lines.join("\n")
}

export function formatIngestControl(response: ApiIngestControlResponse): string {
  const { result } = response
  const lines = [`# Ingest ${response.action}`, ""]
  if (typeof result.resumed === "boolean") lines.push(`Resumed: ${result.resumed ? "yes" : "no"}`)
  if (typeof result.requeued === "number") lines.push(`Requeued: ${result.requeued} task(s)`)
  lines.push("", ...formatSummary(response.summary))
  return lines.join("\n")
}
