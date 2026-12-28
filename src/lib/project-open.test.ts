import { beforeEach, describe, expect, it, vi } from "vitest"

const fs = vi.hoisted(() => ({
  createProject: vi.fn(),
  openProject: vi.fn(),
}))
const identity = vi.hoisted(() => ({
  ensureProjectId: vi.fn(),
  upsertProjectInfo: vi.fn(),
}))
vi.mock("@/commands/fs", () => fs)
vi.mock("@/lib/project-identity", () => identity)

import { createProject, openProject } from "./project-open"

beforeEach(() => {
  vi.clearAllMocks()
  identity.ensureProjectId.mockResolvedValue("id-1")
  identity.upsertProjectInfo.mockResolvedValue(undefined)
})

describe("project-open", () => {
  it("opens a folder and records it in the registry under its id", async () => {
    fs.openProject.mockResolvedValue({ name: "Wiki", path: "/p/wiki" })
    await expect(openProject("/p/wiki")).resolves.toEqual({ id: "id-1", name: "Wiki", path: "/p/wiki" })
    expect(identity.ensureProjectId).toHaveBeenCalledWith("/p/wiki")
    expect(identity.upsertProjectInfo).toHaveBeenCalledWith("id-1", "/p/wiki", "Wiki")
  })

  it("creates a folder and records it the same way", async () => {
    fs.createProject.mockResolvedValue({ name: "New", path: "/p/new" })
    await expect(createProject("New", "/p")).resolves.toEqual({ id: "id-1", name: "New", path: "/p/new" })
    expect(identity.upsertProjectInfo).toHaveBeenCalledWith("id-1", "/p/new", "New")
  })

  it("does not record a project the native command could not open", async () => {
    fs.openProject.mockRejectedValue(new Error("not a wiki folder"))
    await expect(openProject("/p/x")).rejects.toThrow("not a wiki folder")
    expect(identity.upsertProjectInfo).not.toHaveBeenCalled()
  })
})
