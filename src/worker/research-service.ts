/**
 * The worker's calls that add deep research tasks to the queue and start it, or clear the task list.
 * Deep research searches the web and writes a report for each task.
 */
import { startResearchQueue } from "@/lib/deep-research"
import { settings } from "@/ports"
import type { RpcPeer } from "@/rpc/peer"
import { isRecord, stringParam } from "@/rpc/params"
import type { ResearchTask } from "@/stores/research-store"

export interface ResearchTaskList {
  addResearchTasks(tasks: ResearchTask[]): void
  clearResearchTasks(): void
}

/** Deep research runs in the worker while it is on; task changes go to the window as research.task events. */
export function registerResearchService(peer: RpcPeer, list: ResearchTaskList): void {
  peer.handle("research.queue", (params) => {
    const projectPath = stringParam(params, "projectPath")
    // Trusted: the tasks come from the window's own research store.
    const tasks = (isRecord(params) && Array.isArray(params.tasks) ? params.tasks : []) as ResearchTask[]
    list.addResearchTasks(tasks)
    const { llmConfig, searchApiConfig } = settings()
    startResearchQueue(projectPath, llmConfig, searchApiConfig)
    return { ok: true }
  })
  peer.handle("research.clear", () => {
    list.clearResearchTasks()
    return { ok: true }
  })
}
