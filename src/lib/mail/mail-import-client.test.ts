import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ workerCall: vi.fn(), pushSettings: vi.fn(), importMailFolder: vi.fn() }))

vi.mock("@/commands/worker", () => ({ workerCall: mocks.workerCall }))
vi.mock("@/lib/worker-settings", () => ({ pushSettingsToWorker: mocks.pushSettings }))
vi.mock("@/lib/mail/mail-import", () => ({ importMailFolder: mocks.importMailFolder }))

import { setQueueMode } from "@/lib/ingest-queue-client"
import { importMail } from "./mail-import-client"

const project = { id: "p", name: "P", path: "C:/Wiki/P" }
const config = { folder: "D:/Mail", includeMassMail: true }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.workerCall.mockResolvedValue({ written: ["a.md"] })
  mocks.importMailFolder.mockResolvedValue({ written: ["b.md"] })
})

afterEach(() => {
  setQueueMode("local")
})

describe("mail-import-client", () => {
  it("imports in the window while the background worker is off", async () => {
    await expect(importMail(project, config)).resolves.toEqual({ written: ["b.md"] })
    expect(mocks.importMailFolder).toHaveBeenCalledWith(project, "D:/Mail", { includeMassMail: true })
    expect(mocks.workerCall).not.toHaveBeenCalled()
  })

  it("lets the background worker import while it is on, after sending the settings", async () => {
    setQueueMode("worker")
    await expect(importMail({ ...project, extra: 1 } as typeof project, config)).resolves.toEqual({ written: ["a.md"] })
    expect(mocks.pushSettings).toHaveBeenCalled()
    expect(mocks.workerCall).toHaveBeenCalledWith("mail.import", { project, folder: "D:/Mail", includeMassMail: true }, expect.any(Number))
    expect(mocks.importMailFolder).not.toHaveBeenCalled()
  })
})
