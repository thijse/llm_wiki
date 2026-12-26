import { workerCall } from "@/commands/worker"
import { queueMode } from "@/lib/ingest-queue-client"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import { runListBuilder } from "@/lib/list-builder"
import { runPeopleNameResolver } from "@/lib/people-name-resolver"
import { runSourceListLinker } from "@/lib/source-list-linker"

export type LibrarianId = "list-builder" | "source-list-linker" | "people-name-resolver" | "all"

export async function runLibrarian(
  projectPath: string,
  id: LibrarianId = "all",
  trigger?: string,
) {
  if (queueMode() === "worker") {
    await pushSettingsToWorker()
    return workerCall("librarians.run", { projectPath, id, trigger })
  }
  const out: {
    listBuilder?: Awaited<ReturnType<typeof runListBuilder>>
    sourceListLinker?: Awaited<ReturnType<typeof runSourceListLinker>>
    peopleNameResolver?: Awaited<ReturnType<typeof runPeopleNameResolver>>
  } = {}
  if (id === "list-builder" || id === "all") {
    out.listBuilder = await runListBuilder(projectPath, { trigger })
  }
  if (id === "source-list-linker" || id === "all") {
    out.sourceListLinker = await runSourceListLinker(projectPath, { trigger })
  }
  if (id === "people-name-resolver" || id === "all") {
    out.peopleNameResolver = await runPeopleNameResolver(projectPath, { trigger })
  }
  return out
}

export async function stopLibrarianRun(): Promise<void> {
  if (queueMode() === "worker") {
    await workerCall("librarians.stop", {})
  }
}
