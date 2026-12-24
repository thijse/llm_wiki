import { afterEach, describe, expect, it } from "vitest"
import { host, invoke, listen, setHost, type Host } from "./host"

const installedByTestSetup = globalThis.__llmWikiPlatformHost

afterEach(() => {
  globalThis.__llmWikiPlatformHost = installedByTestSetup
})

function fakeHost(calls: unknown[]): Host {
  return {
    async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
      calls.push(["invoke", command, args])
      return "result" as T
    },
    async listen(event) {
      calls.push(["listen", event])
      return () => {}
    },
    async loadStore(name) {
      calls.push(["loadStore", name])
      throw new Error("not used")
    },
    async httpFetch() {
      return globalThis.fetch
    },
  }
}

describe("platform host", () => {
  it("fails with a clear message before a host is installed", async () => {
    globalThis.__llmWikiPlatformHost = undefined
    expect(() => host()).toThrow(/No platform host installed/)
    await expect(invoke("read_file", { path: "x" })).rejects.toThrow(/No platform host installed/)
  })

  it("forwards calls to the installed host", async () => {
    const calls: unknown[] = []
    setHost(fakeHost(calls))
    await expect(invoke<string>("read_file", { path: "a.md" })).resolves.toBe("result")
    await listen("some-event", () => {})
    expect(calls).toEqual([
      ["invoke", "read_file", { path: "a.md" }],
      ["listen", "some-event"],
    ])
  })
})
