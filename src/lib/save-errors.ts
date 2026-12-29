/**
 * Shows failed background saves to the user, so a save that nobody waits for
 * does not fail without notice.
 */
import { activity } from "@/ports"

/**
 * Tells the user that something could not be saved, by adding a failed item to the Activity panel.
 * Use it as the error handler of a save that nobody awaits. Never throws.
 */
export function reportSaveError(what: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err)
  console.warn(`[save] Could not save ${what}:`, err)
  try {
    activity().addItem({ type: "save", title: `Could not save ${what}`, status: "error", detail, filesWritten: [] })
  } catch (portErr) {
    console.warn("[save] Could not show the save error in the Activity panel:", portErr)
  }
}
