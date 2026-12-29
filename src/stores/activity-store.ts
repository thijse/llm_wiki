/**
 * Shared window state (a zustand store) for the list of recent jobs, such as ingest, lint, queries and saves.
 * Each item shows its progress text and the files it wrote; newest items come first.
 */
import { create } from "zustand"

export interface ActivityItem {
  id: string
  type: "ingest" | "lint" | "query" | "save"
  title: string
  status: "running" | "done" | "error"
  detail: string
  filesWritten: string[]
  createdAt: number
}

interface ActivityState {
  items: ActivityItem[]
  addItem: (item: Omit<ActivityItem, "id" | "createdAt">) => string
  updateItem: (id: string, updates: Partial<Pick<ActivityItem, "status" | "detail" | "filesWritten">>) => void
  appendDetail: (id: string, text: string) => void
  /** Insert or replace an item that already has an id (activity reported by the background worker). */
  upsertItem: (item: ActivityItem) => void
  clearDone: () => void
}

let counter = 0

export const useActivityStore = create<ActivityState>((set) => ({
  items: [],

  addItem: (item) => {
    const id = `activity-${++counter}`
    set((state) => ({
      items: [
        { ...item, id, createdAt: Date.now() },
        ...state.items,
      ],
    }))
    return id
  },

  updateItem: (id, updates) =>
    set((state) => ({
      items: state.items.map((item) =>
        item.id === id ? { ...item, ...updates } : item
      ),
    })),

  appendDetail: (id, text) =>
    set((state) => ({
      items: state.items.map((item) =>
        item.id === id ? { ...item, detail: item.detail + text } : item
      ),
    })),

  upsertItem: (item) =>
    set((state) => ({
      items: state.items.some((existing) => existing.id === item.id)
        ? state.items.map((existing) => (existing.id === item.id ? item : existing))
        : [item, ...state.items],
    })),

  clearDone: () =>
    set((state) => ({
      items: state.items.filter((i) => i.status === "running"),
    })),
}))
