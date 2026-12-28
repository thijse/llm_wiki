import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import "@/i18n"
import { ActivityPageContent, RunLog } from "@/components/activity/activity-view"

describe("ActivityPageContent", () => {
  it("shows one card per activity, a working run with its progress, and runs of other projects", () => {
    const runs = [
      { id: "a", activity: "lint", projectPath: "C:/Wiki/P", state: "running" as const, startedAt: 1, step: "Checking pages", progress: { done: 3, total: 12 }, log: [] },
      { id: "b", activity: "ingest", projectPath: "C:/Wiki/P", state: "failed" as const, startedAt: 1, endedAt: 2, error: "Model not reachable", log: [] },
      { id: "c", activity: "ingest", projectPath: "D:/Other Wiki", state: "running" as const, startedAt: 1, step: "Processing x.pdf", log: [] },
    ]
    const html = renderToStaticMarkup(<ActivityPageContent projectPath="C:/Wiki/P" runs={runs} />)
    expect(html).toContain("Sources folder")
    expect(html).toContain("Processing sources")
    expect(html).toContain("Watched folder")
    expect(html).toContain("Duplicate scan")
    expect(html).toContain("List builder")
    expect(html).toContain("Source-list linker")
    expect(html).toContain("Checking pages · 3 of 12")
    expect(html).toContain("animate-spin")
    expect(html).toContain("Model not reachable")
    expect(html).toContain("Other Wiki")
  })

  it("shows the run header and lays out a log line's files in a grid that fills the width", () => {
    const runs = [
      {
        id: "a",
        activity: "lint",
        projectPath: "C:/Wiki/P",
        state: "done" as const,
        startedAt: 1,
        endedAt: 2,
        trigger: "manual",
        log: [{ at: 2, text: "Broken links: 2", refs: [{ kind: "page" as const, path: "wiki/a.md" }, { kind: "page" as const, path: "wiki/b.md" }] }],
      },
    ]
    const html = renderToStaticMarkup(<ActivityPageContent projectPath="C:/Wiki/P" runs={runs} />)
    expect(html).not.toContain("max-w-")
    const log = renderToStaticMarkup(<RunLog run={runs[0]} />)
    expect(log).toContain("Run (manual)")
    expect(log).toContain("Broken links: 2")
    expect(log).toContain("grid-cols-[repeat(auto-fill,minmax(14rem,1fr))]")
    expect(log).toContain(">a.md<")
    expect(log).toContain(">b.md<")
  })

  it("warns at the top of the page when the background worker is not running", () => {
    const html = renderToStaticMarkup(
      <ActivityPageContent
        projectPath="C:/Wiki/P"
        runs={[]}
        workerWarning={{ state: "failed", lastError: "The worker exited (exit code: 1)", nextRetryAtMs: null }}
        onRestartWorker={() => {}}
      />,
    )
    expect(html).toContain("The background program is not running")
    expect(html).toContain("The worker exited (exit code: 1)")
    expect(html).toContain("Start it now")
    expect(renderToStaticMarkup(<ActivityPageContent projectPath="C:/Wiki/P" runs={[]} />)).not.toContain("is not running")
  })

  it("offers Stop only for a run that can be stopped, and shows a card's notes and extra buttons", () => {
    const running = { id: "a", activity: "ingest", projectPath: "C:/Wiki/P", state: "running" as const, startedAt: 1, log: [] }
    const withoutStop = renderToStaticMarkup(<ActivityPageContent projectPath="C:/Wiki/P" runs={[running]} />)
    expect(withoutStop).not.toContain(">Stop<")
    const html = renderToStaticMarkup(
      <ActivityPageContent
        projectPath="C:/Wiki/P"
        runs={[{ ...running, stoppable: true }]}
        actions={{
          ingest: {
            notes: ["Waiting: 3, working on: 1"],
            extraButtons: [{ key: "pause", label: "Pause", onClick: () => {} }],
          },
        }}
      />,
    )
    expect(html).toContain("Stop")
    expect(html).toContain("Waiting: 3, working on: 1")
    expect(html).toContain(">Pause<")
  })

  it("renders installed plugin cards with the same controls and run status as built-in activities", () => {
    const html = renderToStaticMarkup(
      <ActivityPageContent
        projectPath="C:/Wiki/P"
        runs={[
          {
            id: "p1",
            activity: "plugin:tag-index",
            projectPath: "C:/Wiki/P",
            state: "done",
            startedAt: 1,
            endedAt: 2,
            step: "Updated tag index (4 tag(s))",
            log: [],
          },
        ]}
        plugins={[
          {
            activity: "plugin:tag-index",
            title: "Tag Index Builder (v0.1.0)",
            description: "Groups pages by tag.",
            onRunNow: () => {},
            extraButtons: [{ key: "preview", label: "Preview", onClick: () => {} }],
          },
        ]}
      />,
    )
    expect(html).toContain("Tag Index Builder (v0.1.0)")
    expect(html).toContain("Groups pages by tag.")
    expect(html).toContain("Updated tag index (4 tag(s))")
    expect(html).toContain(">Preview<")
  })

  it("displays category tag filter chips and filters built-in and plugin cards by tag", () => {
    const plugins = [
      {
        activity: "plugin:outlook-mail",
        tags: ["connector" as const],
        title: "Outlook Mail Connector (v0.1.0)",
        description: "Imports emails.",
      },
      {
        activity: "plugin:semantic-linker",
        tags: ["librarian" as const, "content-generation" as const],
        title: "Semantic Linker (v0.1.0)",
        description: "Links related pages.",
      },
    ]

    const allHtml = renderToStaticMarkup(
      <ActivityPageContent projectPath="C:/Wiki/P" runs={[]} plugins={plugins} />,
    )
    expect(allHtml).toContain("All (10)")
    expect(allHtml).toContain("Connector (3)")
    expect(allHtml).toContain("Content generation (3)")
    expect(allHtml).toContain("Librarian (4)")
    expect(allHtml).toContain("Maintenance (3)")

    const connectorsOnly = renderToStaticMarkup(
      <ActivityPageContent
        projectPath="C:/Wiki/P"
        runs={[]}
        plugins={plugins}
        initialTagFilter="connector"
      />,
    )
    expect(connectorsOnly).toContain("Watched folder")
    expect(connectorsOnly).toContain("Sources folder")
    expect(connectorsOnly).toContain("Outlook Mail Connector (v0.1.0)")
    expect(connectorsOnly).not.toContain("Processing sources")
    expect(connectorsOnly).not.toContain("Duplicate scan")
    expect(connectorsOnly).not.toContain("Semantic Linker (v0.1.0)")
  })
})
