import { readFileSync } from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"

vi.mock("@/commands/fs", () => realFs)

import { BUILTIN_PROMPT_DEFAULTS, isBuiltinPromptChanged, loadBuiltinPrompts, saveBuiltinPrompt } from "./builtin-prompts"
import { buildAnalysisPrompt, buildGenerationPrompt, buildPageMergeSystemPrompt } from "./ingest"
import { buildCaptionPromptWithContext, CAPTION_PROMPT } from "./vision-caption"

describe("built-in prompts", () => {
  let project: { path: string; cleanup: () => Promise<void> }

  beforeEach(async () => {
    project = await createTempProject("builtin-prompts")
  })

  afterEach(async () => {
    await project.cleanup()
  })

  it("uses the built-in texts until the project changes one, and forgets a change that equals the built-in text", async () => {
    expect(await loadBuiltinPrompts(project.path)).toEqual(BUILTIN_PROMPT_DEFAULTS)
    await saveBuiltinPrompt(project.path, "ingest-merge", "Merge carefully.")
    expect((await loadBuiltinPrompts(project.path))["ingest-merge"]).toBe("Merge carefully.")
    expect(JSON.parse(await readFileRaw(`${project.path}/.llm-wiki/prompts.json`))).toEqual({ "ingest-merge": "Merge carefully." })

    await saveBuiltinPrompt(project.path, "ingest-merge", `${BUILTIN_PROMPT_DEFAULTS["ingest-merge"]}\r\n`)
    expect(JSON.parse(await readFileRaw(`${project.path}/.llm-wiki/prompts.json`))).toEqual({})
    expect(isBuiltinPromptChanged("ingest-merge", BUILTIN_PROMPT_DEFAULTS["ingest-merge"])).toBe(false)
  })

  it("falls back to the built-in texts when the file is broken or holds unknown ids", async () => {
    await writeFileRaw(`${project.path}/.llm-wiki/prompts.json`, "{ not json")
    expect(await loadBuiltinPrompts(project.path)).toEqual(BUILTIN_PROMPT_DEFAULTS)
    await writeFileRaw(`${project.path}/.llm-wiki/prompts.json`, JSON.stringify({ other: "x", "lint-semantic": "  " }))
    expect(await loadBuiltinPrompts(project.path)).toEqual(BUILTIN_PROMPT_DEFAULTS)
  })

  it("keeps the fixed output format when the instructions change", () => {
    const analysis = buildAnalysisPrompt("", "", "source", "", "Only list people.")
    expect(analysis.startsWith("Only list people.")).toBe(true)
    expect(analysis).not.toContain("expert research analyst")

    const generation = buildGenerationPrompt("", "", "", "source.md", undefined, "", undefined, [], [], "- Write short pages.")
    expect(generation).toContain("Other rules:\n- Write short pages.")
    expect(generation).toContain("---FILE: wiki/path/to/page.md---")

    const merge = buildPageMergeSystemPrompt("Merge the two texts.")
    expect(merge.startsWith("Merge the two texts.")).toBe(true)
    expect(merge).toContain("The FIRST character of your response MUST be `-`")
  })

  it("uses changed image instructions with and without surrounding text", () => {
    expect(CAPTION_PROMPT).toBe(BUILTIN_PROMPT_DEFAULTS["image-caption"])
    const withContext = buildCaptionPromptWithContext("Figure 3", "", undefined, "Name the people in the photo.")
    expect(withContext).toContain("Figure 3")
    expect(withContext).toContain("Name the people in the photo.")
    expect(buildCaptionPromptWithContext("Figure 3", "")).toContain("Now describe the image factually")
  })

  it("has the same built-in chat agent text as the Rust agent", () => {
    const rust = readFileSync(path.resolve(__dirname, "../../src-tauri/src/agent/context.rs"), "utf8")
    const match = /pub const DEFAULT_AGENT_INSTRUCTIONS: &str = "((?:[^"\\]|\\.)*)";/.exec(rust)
    expect(match).not.toBeNull()
    const rustText = JSON.parse(`"${match?.[1] ?? ""}"`) as string
    expect(rustText).toBe(BUILTIN_PROMPT_DEFAULTS["chat-agent"])
  })
})
