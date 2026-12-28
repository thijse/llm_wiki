/** The app window's way to apply an accepted proposal; the worker writes it through the write gate. */
import { workerCall } from "@/commands/worker"

/** Applies the change stored on review item `id` and resolves the item. Fails if the page changed since. */
export async function applyProposal(projectPath: string, id: string): Promise<void> {
  await workerCall("reviews.applyProposal", { projectPath, id })
}
