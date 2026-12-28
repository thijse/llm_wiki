import { invoke } from "./host"
import { currentWriteAuthor } from "./write-context"

/** One change to a page: who made it, when, and why (written by the write gate). */
export interface ChangeRecord {
  time: string
  path: string
  author: string
  action: "create" | "update" | "delete"
  reason?: string
  evidence?: string[]
  run?: string
  version?: string
}

/** A page's change records, newest first. */
export function getChangeRecords(projectPath: string, filePath: string): Promise<ChangeRecord[]> {
  return invoke<ChangeRecord[]>("get_change_records", { projectPath, filePath })
}

/**
 * After a page was renamed or merged into another page, moves its change records to the new
 * path and records the move. Paths are project-relative (`wiki/...`).
 */
export function moveChangeRecords(
  projectPath: string,
  fromPath: string,
  toPath: string,
  action: "rename" | "merge",
): Promise<void> {
  const who = currentWriteAuthor()
  return invoke<void>("move_change_records", {
    projectPath,
    fromPath,
    toPath,
    action,
    who: who ? { author: who.author, reason: who.reason } : undefined,
  })
}
