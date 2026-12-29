/** The parts of Tauri's drag-drop event this view uses. */
export type NativeDragDropPayload =
  | { type: "enter"; paths: string[] }
  | { type: "over" }
  | { type: "drop"; paths: string[] }
  | { type: "leave" }

export interface NativeDragDropEventSource {
  onDragDropEvent: (handler: (event: { payload: NativeDragDropPayload }) => void) => Promise<() => void>
}

export interface SourceDropSubscriptionHandlers {
  isActive: () => boolean
  onDraggingChange: (dragging: boolean) => void
  onDrop: (paths: string[]) => void
  onError: (error: unknown) => void
}

/** Turns the window's native drag-and-drop events into hover and drop calls for the Sources view. */
export function subscribeToSourceDrops(
  source: NativeDragDropEventSource,
  handlers: SourceDropSubscriptionHandlers,
): () => void {
  let disposed = false
  let unlisten: (() => void) | undefined

  void source.onDragDropEvent((event) => {
    if (disposed || !handlers.isActive()) return

    switch (event.payload.type) {
      case "enter":
      case "over":
        handlers.onDraggingChange(true)
        break
      case "leave":
        handlers.onDraggingChange(false)
        break
      case "drop":
        handlers.onDraggingChange(false)
        handlers.onDrop(event.payload.paths)
        break
    }
  }).then((stop) => {
    if (disposed) {
      stop()
    } else {
      unlisten = stop
    }
  }).catch((error) => {
    if (!disposed) handlers.onError(error)
  })

  return () => {
    if (disposed) return
    disposed = true
    unlisten?.()
  }
}

export interface DroppedSourcePathImporters<R> {
  isDirectory: (path: string) => Promise<boolean>
  importFiles: (paths: string[]) => Promise<R>
  importFolder: (path: string) => Promise<R>
}

export interface DroppedSourceImportResult<R> {
  results: R[]
  errors: string[]
}

/** The message of an error, or the value as text when it is not an Error. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Sorts dropped paths into files and folders, then sends them through the
 * same import functions as the Sources toolbar.
 */
export async function importDroppedSourcePaths<R>(
  paths: string[],
  importers: DroppedSourcePathImporters<R>,
): Promise<DroppedSourceImportResult<R>> {
  const filePaths: string[] = []
  const folderPaths: string[] = []
  const errors: string[] = []

  const classifications = await Promise.allSettled(
    paths.map((path) => importers.isDirectory(path)),
  )

  for (const [index, classification] of classifications.entries()) {
    const path = paths[index]
    if (classification.status === "rejected") {
      errors.push(`${path}: ${errorMessage(classification.reason)}`)
    } else if (classification.value) {
      folderPaths.push(path)
    } else {
      filePaths.push(path)
    }
  }

  const results: R[] = []
  if (filePaths.length > 0) {
    try {
      results.push(await importers.importFiles(filePaths))
    } catch (error) {
      errors.push(errorMessage(error))
    }
  }

  for (const path of folderPaths) {
    try {
      results.push(await importers.importFolder(path))
    } catch (error) {
      errors.push(`${path}: ${errorMessage(error)}`)
    }
  }

  return { results, errors }
}
