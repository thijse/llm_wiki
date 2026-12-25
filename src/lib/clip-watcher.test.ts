import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  takePendingClips: vi.fn(),
  enqueueIngest: vi.fn(),
  refreshProjectFileTree: vi.fn(),
}))

vi.mock("@/commands/clips", () => ({ takePendingClips: mocks.takePendingClips }))
vi.mock("@/lib/ingest-queue", () => ({ enqueueIngest: mocks.enqueueIngest }))
vi.mock("@/lib/project-file-tree-refresh", () => ({ refreshProjectFileTree: mocks.refreshProjectFileTree }))

import { pickUpClips } from "@/lib/clip-watcher"
import { useWikiStore } from "@/stores/wiki-store"

const project = { id: "p1", name: "P", path: "C:/Wiki/P" }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.enqueueIngest.mockResolvedValue("task-1")
  mocks.refreshProjectFileTree.mockResolvedValue(undefined)
  useWikiStore.setState({
    project,
    llmConfig: { ...useWikiStore.getState().llmConfig, provider: "openai", apiKey: "k", model: "m" },
  })
})

describe("clip pickup", () => {
  it("queues the open project's clips for import and refreshes its file tree", async () => {
    mocks.takePendingClips.mockResolvedValue([
      { projectPath: "C:\\Wiki\\P", filePath: "raw/sources/clips/page.md" },
      { projectPath: "D:/Other", filePath: "raw/sources/clips/other.md" },
    ])
    await pickUpClips()
    expect(mocks.enqueueIngest).toHaveBeenCalledTimes(1)
    expect(mocks.enqueueIngest).toHaveBeenCalledWith("p1", "raw/sources/clips/page.md")
    expect(mocks.refreshProjectFileTree).toHaveBeenCalledWith("C:/Wiki/P", expect.anything())
  })

  it("does not queue clips without a usable model, and ignores a failing check", async () => {
    useWikiStore.setState({ llmConfig: { ...useWikiStore.getState().llmConfig, provider: "openai", apiKey: "", model: "" } })
    mocks.takePendingClips.mockResolvedValueOnce([{ projectPath: "C:/Wiki/P", filePath: "raw/sources/clips/page.md" }])
    await pickUpClips()
    expect(mocks.enqueueIngest).not.toHaveBeenCalled()

    mocks.takePendingClips.mockRejectedValueOnce(new Error("core not ready"))
    await expect(pickUpClips()).resolves.toBeUndefined()
  })
})
