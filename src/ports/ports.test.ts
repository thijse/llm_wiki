import { afterEach, describe, expect, it } from "vitest"
import { activity, chat, installWorkflowPorts, reviews, settings, workspace } from "@/ports"
import { useActivityStore } from "@/stores/activity-store"
import { setReviewForwarder, useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"

const installedByTestSetup = globalThis.__llmWikiWorkflowPorts

afterEach(() => {
  globalThis.__llmWikiWorkflowPorts = installedByTestSetup
  useActivityStore.setState({ items: [] })
  useReviewStore.setState({ items: [] })
  useWikiStore.setState({ project: null })
})

describe("workflow ports", () => {
  it("fail with a clear message before they are installed", () => {
    globalThis.__llmWikiWorkflowPorts = undefined
    expect(() => settings()).toThrow(/No workflow ports installed/)
  })

  it("refuse the chat-driven ingest where no chat exists", () => {
    installWorkflowPorts({ ...installedByTestSetup!, chat: undefined })
    expect(() => chat()).toThrow(/only available in the app window/)
  })

  describe("screen implementation", () => {
    it("reads settings from the wiki store", () => {
      useWikiStore.setState({ outputLanguage: "Dutch" })
      expect(settings().outputLanguage).toBe("Dutch")
    })

    it("writes activity to the activity store and reads it back", () => {
      const id = activity().addItem({ type: "ingest", title: "a.md", status: "running", detail: "", filesWritten: [] })
      activity().updateItem(id, { status: "error", detail: "failed" })
      expect(activity().getItem(id)).toMatchObject({ status: "error", detail: "failed" })
      expect(useActivityStore.getState().items).toHaveLength(1)
    })

    it("applies review changes to the open project's store, and hands other projects to the owner", async () => {
      useWikiStore.setState({ project: { id: "p1", name: "P", path: "C:/Wiki/P" } })
      const forwarded: string[] = []
      setReviewForwarder(async (projectPath) => {
        forwarded.push(projectPath)
      })
      try {
        const add = { kind: "add" as const, items: [{ type: "confirm" as const, title: "T", description: "", options: [] }] }
        await reviews().apply("D:/Other", [add])
        expect(useReviewStore.getState().items).toHaveLength(0)
        expect(forwarded).toEqual(["D:/Other"])
        await reviews().apply("c:/wiki/p", [add])
        expect(useReviewStore.getState().items).toHaveLength(1)
        // The open project's change reaches the owner through the store.
        expect(forwarded).toEqual(["D:/Other", "C:/Wiki/P"])
      } finally {
        setReviewForwarder(null)
      }
    })

    it("skips the review sweep when the queue was cleared meanwhile", async () => {
      const controller = new AbortController()
      controller.abort()
      await expect(workspace().queueDrained("C:/Wiki/P", controller.signal)).resolves.toBeUndefined()
    })
  })
})
