/** The app window's way to the built-in librarians, which run in the background worker. */
import { workerCall } from "@/commands/worker"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import type {
  PeopleResolverConfig,
  PeopleResolverSnapshot,
  PeopleReviewDecision,
} from "@/lib/people-name-resolver"

export type LibrarianId = "list-builder" | "source-list-linker" | "people-name-resolver" | "hub-review" | "all"
export type { PeopleResolverConfig, PeopleResolverSnapshot, PeopleReviewDecision }

export async function runLibrarian(
  projectPath: string,
  id: LibrarianId = "all",
  trigger?: string,
) {
  await pushSettingsToWorker()
  return workerCall("librarians.run", { projectPath, id, trigger })
}

export async function stopLibrarianRun(): Promise<void> {
  await workerCall("librarians.stop", {})
}

export async function fetchPeopleResolverSnapshot(
  projectPath: string,
): Promise<PeopleResolverSnapshot> {
  return workerCall<PeopleResolverSnapshot>("librarians.getPeopleSnapshot", { projectPath })
}

export async function updatePeopleResolverConfig(
  projectPath: string,
  config: Partial<PeopleResolverConfig>,
): Promise<PeopleResolverConfig> {
  return workerCall<PeopleResolverConfig>("librarians.savePeopleConfig", { projectPath, config })
}

export async function submitPeopleReviewDecision(
  projectPath: string,
  decision: PeopleReviewDecision,
): Promise<PeopleResolverSnapshot> {
  return workerCall<PeopleResolverSnapshot>("librarians.applyPeopleDecision", {
    projectPath,
    decision,
  })
}

export type PeopleManagedFileId = "people-rules" | "people-resolver-config"

export async function readPeopleManagedFile(
  projectPath: string,
  fileId: PeopleManagedFileId,
): Promise<{ text: string; defaultText: string }> {
  return workerCall<{ text: string; defaultText: string }>("librarians.readPeopleFile", {
    projectPath,
    fileId,
  })
}

export async function savePeopleManagedFile(
  projectPath: string,
  fileId: PeopleManagedFileId,
  text: string,
): Promise<{ text: string }> {
  return workerCall<{ text: string }>("librarians.savePeopleFile", {
    projectPath,
    fileId,
    text,
  })
}
