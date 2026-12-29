/**
 * The app's own message and confirmation dialogs, used instead of the browser's `alert` and `confirm`.
 * Requests wait in a queue and are shown one at a time; each call returns a promise that settles when
 * the user closes its dialog.
 */
import { create } from "zustand"

export type AppDialogVariant = "default" | "destructive"

export interface AppDialogOptions {
  title?: string
  message: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: AppDialogVariant
}

interface DialogRequest extends AppDialogOptions {
  id: number
  kind: "alert" | "confirm"
  resolve: (value: boolean) => void
}

interface AppDialogState {
  current: DialogRequest | null
  queue: DialogRequest[]
  enqueue: (request: DialogRequest) => void
  settle: (requestId: number, value: boolean) => void
}

export const useAppDialogStore = create<AppDialogState>((set, get) => ({
  current: null,
  queue: [],
  enqueue: (request) => {
    if (!get().current) {
      set({ current: request })
      return
    }
    set((state) => ({ queue: [...state.queue, request] }))
  },
  settle: (requestId, value) => {
    const { current, queue } = get()
    // Events from a dialog that has just been replaced can arrive late (for
    // example a double-click or a closing transition). Never let an old host
    // settle the next queued confirmation.
    if (!current || current.id !== requestId) return
    const [next, ...rest] = queue
    set({ current: next ?? null, queue: rest })
    current.resolve(value)
  },
}))

let nextDialogId = 1

/** Queues a dialog and returns a promise that gives true when the user confirms and false otherwise. */
function enqueueDialog(
  kind: DialogRequest["kind"],
  options: AppDialogOptions,
): Promise<boolean> {
  return new Promise((resolve) => {
    useAppDialogStore.getState().enqueue({
      ...options,
      id: nextDialogId++,
      kind,
      resolve,
    })
  })
}

const appDialogApi = {
  alert: async (options: AppDialogOptions): Promise<void> => {
    await enqueueDialog("alert", options)
  },
  confirm: (options: AppDialogOptions): Promise<boolean> =>
    enqueueDialog("confirm", options),
}

/** Gives components the `alert` and `confirm` functions; the same object is returned on every call. */
export function useAppDialog() {
  return appDialogApi
}
