import { beforeEach, describe, expect, it, vi } from "vitest"

const files = vi.hoisted(() => new Map<string, string>())
const readCalls = vi.hoisted(() => [] as string[])

vi.mock("@/commands/fs", () => ({
  createDirectory: vi.fn(async () => {}),
  fileExists: vi.fn(async (p: string) => files.has(p)),
  readFile: vi.fn(async (p: string) => {
    readCalls.push(p)
    if (p.endsWith(".docx")) {
      // Stands in for the Rust document reader, which also leaves a text copy in .cache/.
      const dir = p.slice(0, p.lastIndexOf("/"))
      files.set(`${dir}/.cache/${p.slice(dir.length + 1)}.txt`, "cached")
      return "Heading\n\nBody text from the Word file."
    }
    const v = files.get(p)
    if (v === undefined) throw new Error(`missing ${p}`)
    return v
  }),
  writeFileAtomic: vi.fn(async (p: string, c: string) => {
    files.set(p, c)
  }),
  writeFileBase64: vi.fn(async (p: string, c: string) => {
    files.set(p, c)
  }),
  deleteFile: vi.fn(async (p: string) => {
    files.delete(p)
  }),
}))
vi.mock("@/lib/platform-services", () => ({ describeImageWithModelRole: vi.fn() }))

import { isBlockedSensitiveAttachmentName, processAttachment } from "./attachment-preprocessor"

describe("attachment preprocessor", () => {
  beforeEach(() => {
    files.clear()
    readCalls.length = 0
  })

  it("converts Word files with the document reader and cleans up the temporary files", async () => {
    const res = await processAttachment("/proj", { name: "plan.docx", base64: "AAEC" })
    expect(res.keep).toBe(true)
    expect(res.summary).toContain("Body text from the Word file.")
    const left = Array.from(files.keys())
    expect(left.some((k) => k.endsWith(".docx"))).toBe(false)
    expect(left.some((k) => k.includes("/.cache/"))).toBe(false)
    expect(left.some((k) => k.endsWith(".txt"))).toBe(true)

    // The second time the text comes from the attachment cache.
    readCalls.length = 0
    await processAttachment("/proj", { name: "copy.docx", base64: "AAEC" })
    expect(readCalls.every((p) => p.endsWith(".txt"))).toBe(true)
  })

  it("still blocks HR file names before reading them", async () => {
    expect(isBlockedSensitiveAttachmentName("salary-2026.xlsx")).toBe(true)
    const res = await processAttachment("/proj", { name: "salary-2026.xlsx", base64: "AAEC" })
    expect(res.keep).toBe(false)
    expect(readCalls).toHaveLength(0)
  })
})
