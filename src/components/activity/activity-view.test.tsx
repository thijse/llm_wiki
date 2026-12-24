import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import "@/i18n"
import { ActivityPageContent } from "@/components/activity/activity-view"

describe("ActivityPageContent", () => {
  it("shows one card per activity, a working run with its progress, and runs of other projects", () => {
    const runs = [
      { id: "a", activity: "lint", projectPath: "C:/Wiki/P", state: "running" as const, startedAt: 1, step: "Checking pages", progress: { done: 3, total: 12 }, log: [] },
      { id: "b", activity: "ingest", projectPath: "C:/Wiki/P", state: "failed" as const, startedAt: 1, endedAt: 2, error: "Model not reachable", log: [] },
      { id: "c", activity: "ingest", projectPath: "D:/Other Wiki", state: "running" as const, startedAt: 1, step: "Processing x.pdf", log: [] },
    ]
    const html = renderToStaticMarkup(<ActivityPageContent projectPath="C:/Wiki/P" runs={runs} />)
    expect(html).toContain("Processing sources")
    expect(html).toContain("Watched folder")
    expect(html).toContain("Duplicate scan")
    expect(html).toContain("Checking pages · 3 of 12")
    expect(html).toContain("animate-spin")
    expect(html).toContain("Model not reachable")
    expect(html).toContain("Other Wiki")
  })
})
