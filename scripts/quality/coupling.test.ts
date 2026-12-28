import { describe, expect, it } from "vitest"
import { couplings, parseCommits } from "./coupling.mjs"

describe("parseCommits", () => {
  it("groups file names per commit and leaves out tests, data and text files", () => {
    const log = "--a1\nsrc/a.ts\nsrc/a.test.ts\n\n--b2\nsrc/b.ts\nsrc/data.json\nREADME.md\nsrc-tauri/src/x.rs\n"
    expect(parseCommits(log)).toEqual([["src/a.ts"], ["src/b.ts", "src-tauri/src/x.rs"]])
  })
})

describe("couplings", () => {
  it("counts shared commits, computes the degree and marks pairs across languages", () => {
    const commits = [
      ["src/a.ts", "src-tauri/src/a.rs"],
      ["src/a.ts", "src-tauri/src/a.rs"],
      ["src/a.ts", "src/b.ts"],
      ["src-tauri/src/a.rs"],
    ]
    const result = couplings(commits, { maxFiles: 10, minShared: 2 })
    expect(result).toMatchObject({ commits: 4, used: 3 })
    expect(result.pairs).toEqual([{ a: "src-tauri/src/a.rs", b: "src/a.ts", shared: 2, degree: 80, acrossLanguages: true }])
  })

  it("skips big commits, which would couple everything with everything", () => {
    const big = ["src/a.ts", "src/b.ts", "src/c.ts"]
    const result = couplings([big, big, ["src/a.ts", "src/b.ts"]], { maxFiles: 2, minShared: 1 })
    expect(result.used).toBe(1)
    expect(result.pairs.map((p) => [p.a, p.b, p.shared])).toEqual([["src/a.ts", "src/b.ts", 1]])
  })
})
