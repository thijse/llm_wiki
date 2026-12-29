/**
 * The app window's way to read the triage inbox and to settle items in it. The
 * work happens in the background worker.
 */
import { workerCall } from "@/commands/worker"
import type { TriageInboxItem } from "@/lib/source-triage"
import type { TriageResolutionAction } from "@/lib/triage-inbox-service"

/** Returns the items waiting for the user's decision in this project. */
export async function fetchTriageInbox(projectPath: string): Promise<TriageInboxItem[]> {
  return workerCall<TriageInboxItem[]>("triage.listInbox", { projectPath })
}

/** Applies the user's decision to one inbox item and returns the items still waiting. */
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
