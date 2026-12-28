import { describe, expect, it } from "vitest"
import { findSilentCatches } from "./silent-catch.mjs"

const lines = (src: string) => findSilentCatches(src, "src/x.ts").map((f) => f.line)

describe("findSilentCatches", () => {
  it("reports handlers that drop the error", () => {
    const src = [
      "save().catch(() => {})",
      "save().catch(() => undefined)",
      "save().catch(() => null)",
      "save().catch(function () {})",
      "save().then(ok, () => {})",
      "save().catch(noop)",
    ].join("\n")
    expect(lines(src)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it("accepts handlers that do something or explain themselves", () => {
    const src = [
      "save().catch((e) => console.warn(e))",
      "save().catch(() => { showError() })",
      "save().catch(() => { /* the folder may already exist */ })",
      "save().catch(() => {\n  // best effort: the cache is rebuilt on the next start\n})",
      "save().then(() => {})",
      "save().catch(report)",
    ].join("\n")
    expect(lines(src)).toEqual([])
  })

  it("names the called function without its arguments", () => {
    const [f] = findSilentCatches("saveItems(path, state.items).catch(() => {})", "src/a.ts")
    expect(f?.message).toMatch(/^\.catch\(\) drops the error of saveItems;/)
  })

  it("parses TSX", () => {
    const src = "export const A = () => <button onClick={() => { save().catch(() => {}) }} />"
    expect(findSilentCatches(src, "src/a.tsx")).toHaveLength(1)
  })
})
