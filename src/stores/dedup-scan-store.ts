import { create } from "zustand"
import type { DuplicateGroup } from "@/lib/dedup"
import type { DuplicateDetectionProgress } from "@/lib/dedup-runner"

export interface GroupUiEntry {
  group: DuplicateGroup
  canonicalSlug: string
  /** Becomes true when the user marks the group as "not duplicates" in this session. */
  skipped: boolean
}

interface DedupScanState {
  /** The project the scan below belongs to. */
  projectPath: string | null
  scanning: boolean
  progress: DuplicateDetectionProgress | null
  error: string | null
  completed: boolean
  groups: GroupUiEntry[]
  setGroups: (update: (groups: GroupUiEntry[]) => GroupUiEntry[]) => void
}

/** The latest duplicate scan, shared by the Review page's Duplicates tab and the Activity page. */
export const useDedupScanStore = create<DedupScanState>((set) => ({
  projectPath: null,
  scanning: false,
  progress: null,
  error: null,
  completed: false,
  groups: [],
  setGroups: (update) => set((state) => ({ groups: update(state.groups) })),
}))
