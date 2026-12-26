import { invoke } from "./host"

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
