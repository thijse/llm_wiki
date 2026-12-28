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

async function register(name: string, path: string): Promise<WikiProject> {
  const id = await ensureProjectId(path)
  await upsertProjectInfo(id, path, name)
  return { id, name, path }
}
