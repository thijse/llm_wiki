import { workerCall } from "@/commands/worker"
import { queueMode } from "@/lib/ingest-queue-client"
import type { TriageInboxItem } from "@/lib/source-triage"
import {
  getTriageInboxItems,
  resolveTriageInboxItem,
  type TriageResolutionAction,
} from "@/lib/triage-inbox-service"

export async function fetchTriageInbox(projectPath: string): Promise<TriageInboxItem[]> {
  if (queueMode() === "worker") {
    return workerCall<TriageInboxItem[]>("triage.listInbox", { projectPath })
  }
  return getTriageInboxItems(projectPath)
}

export async function resolveTriageItem(
  projectPath: string,
  pluginId: string,
  itemId: string,
  action: TriageResolutionAction,
): Promise<TriageInboxItem[]> {
  if (queueMode() === "worker") {
    return workerCall<TriageInboxItem[]>("triage.resolve", {
      projectPath,
      pluginId,
      itemId,
      action,
    })
  }
  return resolveTriageInboxItem(projectPath, pluginId, itemId, action)
}
