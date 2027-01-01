import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"

vi.mock("@/commands/fs", () => realFs)

const mockGenerate = vi.hoisted(() => vi.fn())
vi.mock("@/lib/platform-services", async () => {
  const actual = await vi.importActual<typeof import("@/lib/platform-services")>("@/lib/platform-services")
  return { ...actual, generateWithModelRole: mockGenerate }
})

import { promptsUsingPlaceholder } from "./prompt-placeholders"
import { isTriagePrompt, tryPrompt } from "./prompt-try"
import { loadTriagePromptParts, saveTriagePromptPart } from "./triage-prompts"

describe("prompt editor helpers", () => {
  let project: { path: string; cleanup: () => Promise<void> }

  beforeEach(async () => {
    project = await createTempProject("prompt-try")
    mockGenerate.mockReset()
    mockGenerate.mockResolvedValue({ text: "{\"scope\":\"work\"}", role: "light", provider: "p", model: "m" })
  })

  afterEach(async () => {
    await project.cleanup()
  })

  it("sends a plain prompt as written, with the run placeholders filled in", async () => {
    const result = await tryPrompt({ projectPath: project.path, promptText: "Summarise for {{project}}.", sample: "Some text", role: "medium" })
    const sent = mockGenerate.mock.calls[0][0]
    expect(sent.role).toBe("medium")
    expect(sent.systemPrompt).toBe(`Summarise for ${project.path.split("/").pop()}.`)
    expect(sent.userPrompt).toBe("Some text")
    expect(result.answer).toBe("{\"scope\":\"work\"}")
    expect(result.model).toBe("p / m")
  })

  it("sends a triage prompt the way triage does, with the chosen answer format", async () => {
    await saveTriagePromptPart(project.path, "owner", "Sam Example")
    await writeFileRaw(`${project.path}/purpose.md`, "A wiki about the demo project.")
    const prompt = "Sort items for {{owner}}.\n{{verdict-format}}"
    expect(isTriagePrompt(prompt)).toBe(true)
    const result = await tryPrompt({
      projectPath: project.path,
      promptText: prompt,
      sample: "Budget meeting moved\nThe meeting is now on Friday.",
      mode: "scope-only",
    })
    expect(result.systemPrompt).toContain("Sort items for Sam Example.")
    expect(result.systemPrompt).not.toContain("\"value\"")
    expect(result.userPrompt).toContain("What this wiki is for:\nA wiki about the demo project.")
    expect(result.userPrompt).toContain("Title: Budget meeting moved")
    expect(result.userPrompt).toContain("Content:\nBudget meeting moved\nThe meeting is now on Friday.")
  })

  it("saves one shared part and keeps the others and the file's comments", async () => {
    await saveTriagePromptPart(project.path, "notes", "Customer escalations always matter.")
    await saveTriagePromptPart(project.path, "owner", "Sam Example")
    const parts = await loadTriagePromptParts(project.path)
    expect(parts.owner).toBe("Sam Example")
    expect(parts.notes).toBe("Customer escalations always matter.")
    expect(parts.hrMaterial).toContain("private")
    const raw = await readFileRaw(`${project.path}/.llm-wiki/triage-prompt-parts.json`)
    expect(raw).toContain("// Shared parts of the triage prompts")
  })

  it("lists the prompts that use a placeholder", () => {
    const prompts = [
      { id: "Mail: triage", text: "For {{ owner }}" },
      { id: "Teams: triage", text: "{{notes}}" },
    ]
    expect(promptsUsingPlaceholder("owner", prompts)).toEqual(["Mail: triage"])
    expect(promptsUsingPlaceholder("hr-material", prompts)).toEqual([])
  })
})
