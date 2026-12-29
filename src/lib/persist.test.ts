import { beforeEach, describe, expect, it, vi } from "vitest"

const fs = vi.hoisted(() => ({
  createDirectory: vi.fn(),
  writeFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  readFile: vi.fn(),
  fileExists: vi.fn(),
  listDirectory: vi.fn(),
}))
vi.mock("@/commands/fs", () => fs)

import { saveLintItems, saveReviewItems } from "./persist"

beforeEach(() => {
  vi.clearAllMocks()
  fs.createDirectory.mockResolvedValue(undefined)
  fs.writeFile.mockResolvedValue(undefined)
})

describe("saving into .llm-wiki", () => {
  it("stops with the folder error and writes nothing when the folder cannot be created", async () => {
    fs.createDirectory.mockRejectedValue(new Error("Failed to create directory: access denied"))
    await expect(saveReviewItems("/p", [])).rejects.toThrow("access denied")
    await expect(saveLintItems("/p", [])).rejects.toThrow("access denied")
    expect(fs.writeFile).not.toHaveBeenCalled()
  })

  it("creates the folders and writes the file", async () => {
    await saveReviewItems("/p", [])
    expect(fs.createDirectory).toHaveBeenCalledWith("/p/.llm-wiki/chats")
    expect(fs.writeFile).toHaveBeenCalledWith("/p/.llm-wiki/review.json", "[]")
  })
})
