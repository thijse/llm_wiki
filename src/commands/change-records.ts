/**
 * Window-side access to the change records that the write gate in the Rust core keeps for each page.
 * An AI author uses these records to see who changed a page recently and why, before it edits the page.
 */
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
  /** The Activity that made the change (ingest, list-builder, plugin:<id>, chat, api:<client>). */
  activity?: string
  version?: string
}

export interface RecentChanges {
  records: ChangeRecord[]
  /** The same records as a note for a model prompt; empty when there are none. */
  note: string
}

/** Changes to a page by authors other than `reader` in the last 30 days: what an AI author must respect. */
export function getRecentChanges(projectPath: string, filePath: string, reader: string): Promise<RecentChanges> {
  return invoke<RecentChanges>("get_recent_changes", { projectPath, filePath, reader })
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
