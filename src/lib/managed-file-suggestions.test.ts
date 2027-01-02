import { describe, expect, it } from "vitest"
import { parseSuggestions, withAcceptedEntry, withoutSuggestion } from "./managed-file-suggestions"

const data = {
  suggestions: [
    {
      fingerprint: "skip:sender:builds@example.com",
      field: "sender",
      pattern: "^builds@example\\.com$",
      action: "skip",
      note: "Repeated build mail",
      threadIds: ["t1", "t2", "t3"],
      evidence: [{ threadId: "t1", title: "Build 1 passed", date: "2026-01-05", reason: "Automated" }, { bad: true }],
      options: [
        { label: "Subject starts with Build", field: "subject", pattern: "^Build", action: "skip" },
        { label: "No fields" },
        { field: "sender" },
      ],
    },
    { pattern: "no fingerprint" },
    "not an object",
  ],
}

describe("managed file suggestions", () => {
  it("reads valid suggestions and keeps only the entry fields for the target list", () => {
    const list = parseSuggestions(data)
    expect(list).toHaveLength(1)
    expect(list[0].entry).toEqual({ field: "sender", pattern: "^builds@example\\.com$", action: "skip", note: "Repeated build mail" })
    expect(list[0].evidence).toEqual([{ title: "Build 1 passed", date: "2026-01-05", reason: "Automated" }])
    expect(list[0].options).toEqual([
      { label: "Subject starts with Build", fields: { field: "subject", pattern: "^Build", action: "skip" } },
    ])
    expect(parseSuggestions(null)).toEqual([])
    expect(parseSuggestions({ suggestions: "x" })).toEqual([])
  })

  it("removes one suggestion and keeps other fields of the file", () => {
    const next = withoutSuggestion({ ...data, version: 2 }, "skip:sender:builds@example.com")
    expect(next.version).toBe(2)
    expect(next.suggestions).toHaveLength(2)
  })

  it("appends an accepted entry once, creating the list when it is missing", () => {
    const entry = { field: "sender", pattern: "^a$", action: "skip" }
    const target = { file: "mail-rules", list: "rules" }
    const first = withAcceptedEntry({ other: 1 }, target, entry)
    expect(first).toEqual({ other: 1, rules: [entry] })
    expect(withAcceptedEntry(first, target, { ...entry })).toEqual(first)
  })
})
