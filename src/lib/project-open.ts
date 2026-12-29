/**
 * Creates or opens a project folder and makes sure the project has a lasting id in the project registry.
 */
import { createProject as createProjectFolder, openProject as openProjectFolderCommand } from "@/commands/fs"
import { ensureProjectId, upsertProjectInfo } from "@/lib/project-identity"
import type { WikiProject } from "@/types/wiki"

/** Creates a project folder and records it in the project registry. */
export async function createProject(name: string, path: string): Promise<WikiProject> {
  const raw = await createProjectFolder(name, path)
  return register(raw.name, raw.path)
}

/** Opens a project folder and records it in the project registry. */
export async function openProject(path: string): Promise<WikiProject> {
  const raw = await openProjectFolderCommand(path)
  return register(raw.name, raw.path)
}

/** Gives the project folder an id if it has none, and saves its name and path in the registry. */
async function register(name: string, path: string): Promise<WikiProject> {
  const id = await ensureProjectId(path)
  await upsertProjectInfo(id, path, name)
  return { id, name, path }
}
