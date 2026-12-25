/** The app window's way to the mail import: in the background worker when it is on, otherwise here. */
import { workerCall } from "@/commands/worker"
import { queueMode } from "@/lib/ingest-queue-client"
import { pushSettingsToWorker } from "@/lib/worker-settings"
import type { MailImportConfig } from "@/lib/project-store"
import type { MailImportResult } from "@/lib/mail/mail-import"
import type { WikiProject } from "@/types/wiki"

/** Reading thousands of mails can take a while. */
const IMPORT_TIMEOUT_MS = 60 * 60_000

export async function importMail(project: WikiProject, config: MailImportConfig): Promise<MailImportResult> {
  if (queueMode() === "worker") {
    await pushSettingsToWorker()
    return workerCall<MailImportResult>(
      "mail.import",
      {
        project: { id: project.id, name: project.name, path: project.path },
        folder: config.folder,
        includeMassMail: config.includeMassMail,
      },
      IMPORT_TIMEOUT_MS,
    )
  }
  const { importMailFolder } = await import("@/lib/mail/mail-import")
  return importMailFolder(project, config.folder, { includeMassMail: config.includeMassMail })
}
