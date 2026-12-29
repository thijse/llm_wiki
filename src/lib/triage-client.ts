import { workerCall } from "@/commands/worker"
import type { TriageInboxItem } from "@/lib/source-triage"
import type { TriageResolutionAction } from "@/lib/triage-inbox-service"

export async function fetchTriageInbox(projectPath: string): Promise<TriageInboxItem[]> {
  return workerCall<TriageInboxItem[]>("triage.listInbox", { projectPath })
}

export async function resolveTriageItem(
  projectPath: string,
  pluginId: string,
  itemId: string,
  action: TriageResolutionAction,
): Promise<TriageInboxItem[]> {
  return workerCall<TriageInboxItem[]>("triage.resolve", {
    projectPath,
    pluginId,
    itemId,
    action,
  })
}
