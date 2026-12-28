import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, realFs, writeFileRaw } from "@/test-helpers/fs-temp"

vi.mock("@/commands/fs", () => realFs)

import { readProjectInstructionFile } from "@/lib/project-instructions"
import { loadProjectWikiSchemaRouting } from "@/lib/wiki-schema"

const ROUTING_SCHEMA = "## Page Types\n\n| Type | Directory |\n|---|---|\n| meeting | wiki/meetings/ |\n"

let project: { path: string; cleanup: () => Promise<void> }

beforeEach(async () => {
  project = await createTempProject("instructions")
})

afterEach(async () => {
  await project.cleanup()
})

describe("project instruction files", () => {
  it("reads schema.md and purpose.md from the project root", async () => {
    await writeFileRaw(`${project.path}/schema.md`, "root schema")
    await writeFileRaw(`${project.path}/wiki/schema.md`, "old schema")
    await writeFileRaw(`${project.path}/purpose.md`, "root purpose")
    await expect(readProjectInstructionFile(project.path, "schema.md")).resolves.toBe("root schema")
    await expect(readProjectInstructionFile(project.path, "purpose.md")).resolves.toBe("root purpose")
  })

  it("falls back to an older project's wiki/ copy, and to empty text when there is none", async () => {
    await writeFileRaw(`${project.path}/wiki/purpose.md`, "old purpose")
    await expect(readProjectInstructionFile(project.path, "purpose.md")).resolves.toBe("old purpose")
    await expect(readProjectInstructionFile(project.path, "schema.md")).resolves.toBe("")
  })

  it("gives schema routing the same file the ingest prompt gets", async () => {
    await writeFileRaw(`${project.path}/wiki/schema.md`, ROUTING_SCHEMA)
    await expect(loadProjectWikiSchemaRouting(project.path)).resolves.toEqual({
      typeDirs: { meeting: "wiki/meetings" },
    })
  })
})
