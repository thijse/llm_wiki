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

/** Sends the current settings to the background worker, then asks it to run one librarian or all of them. */
export async function runLibrarian(
  projectPath: string,
  id: LibrarianId = "all",
  trigger?: string,
) {
  await pushSettingsToWorker()
  return workerCall("librarians.run", { projectPath, id, trigger })
}

/** Asks the background worker to stop the librarian run in progress. */
export async function stopLibrarianRun(): Promise<void> {
  await workerCall("librarians.stop", {})
}

/** Gets the current state of the people name resolver for the project from the worker. */
export async function fetchPeopleResolverSnapshot(
  projectPath: string,
): Promise<PeopleResolverSnapshot> {
  return workerCall<PeopleResolverSnapshot>("librarians.getPeopleSnapshot", { projectPath })
}

/** Saves changed settings of the people name resolver and returns the full settings. */
export async function updatePeopleResolverConfig(
  projectPath: string,
  config: Partial<PeopleResolverConfig>,
): Promise<PeopleResolverConfig> {
  return workerCall<PeopleResolverConfig>("librarians.savePeopleConfig", { projectPath, config })
}

/** Sends the user's decision on a people review item to the worker and returns the updated resolver state. */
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

/** Reads the people rules or resolver settings file, together with its default text. */
export async function readPeopleManagedFile(
  projectPath: string,
  fileId: PeopleManagedFileId,
): Promise<{ text: string; defaultText: string }> {
  return workerCall<{ text: string; defaultText: string }>("librarians.readPeopleFile", {
    projectPath,
    fileId,
  })
}

/** Saves the edited text of the people rules or resolver settings file and returns the saved text. */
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
