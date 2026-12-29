import { describe, expect, it } from "vitest"
import { buildScriptName, checkResources, repoPath, resourceSources } from "./bundled-resources.mjs"

const main = { file: "src-tauri/tauri.conf.json", json: { build: { beforeBuildCommand: "npm run build:desktop" } } }
const windows = { file: "src-tauri/tauri.windows.conf.json", json: { bundle: { resources: { "pdfium/pdfium.dll": "pdfium/pdfium.dll", "../dist-plugins": "plugins" } } } }
const producers = { "dist-plugins": "npm run build:plugins" }
const tracked = (path: string) => path === "src-tauri/pdfium/pdfium.dll"

describe("resourceSources and repoPath", () => {
  it("reads resource lists and maps, and resolves paths from src-tauri/", () => {
    expect(resourceSources({ bundle: { resources: ["a", "../b"] } })).toEqual(["a", "../b"])
    expect(resourceSources(windows.json)).toEqual(["pdfium/pdfium.dll", "../dist-plugins"])
    expect(resourceSources({})).toEqual([])
    expect(repoPath("../dist-plugins")).toBe("dist-plugins")
    expect(repoPath("node/node.exe")).toBe("src-tauri/node/node.exe")
    expect(repoPath("..\\mcp-server\\dist")).toBe("mcp-server/dist")
  })

  it("finds the npm script of the build command", () => {
    expect(buildScriptName([windows, main])).toBe("build:desktop")
    expect(buildScriptName([{ file: "x", json: { build: { beforeBuildCommand: "vite build" } } }])).toBeNull()
  })
})

describe("checkResources", () => {
  it("passes when every untracked resource is built by the build command", () => {
    const scripts = { "build:desktop": "npm run build && npm run build:plugins", "build:plugins": "node x.mjs" }
    expect(checkResources({ configs: [main, windows], tracked, scripts, producers })).toEqual([])
  })

  it("reports a resource whose build step is missing from the build command", () => {
    const scripts = { "build:desktop": "npm run build", "build:plugins": "node x.mjs" }
    expect(checkResources({ configs: [main, windows], tracked, scripts, producers })).toEqual([
      expect.objectContaining({ rule: "resource-not-built", path: "src-tauri/tauri.windows.conf.json", message: expect.stringContaining("dist-plugins") }),
    ])
  })

  it("does not accept a step name that only appears inside a longer one", () => {
    const scripts = { "build:desktop": "npm run build:plugins-old", "build:plugins": "node x.mjs", "build:plugins-old": "node y.mjs" }
    expect(checkResources({ configs: [main, windows], tracked, scripts, producers })).toHaveLength(1)
  })

  it("reports a build step whose npm script does not exist", () => {
    const scripts = { "build:desktop": "npm run build:plugins" }
    expect(checkResources({ configs: [main, windows], tracked, scripts, producers })).toEqual([expect.objectContaining({ rule: "resource-not-built", message: expect.stringContaining('no script "build:plugins"') })])
  })

  it("reports an untracked resource that has no known build step", () => {
    const scripts = { "build:desktop": "npm run build:plugins", "build:plugins": "node x.mjs" }
    expect(checkResources({ configs: [main, windows], tracked: () => false, scripts, producers })).toEqual([
      expect.objectContaining({ rule: "unknown-resource", message: expect.stringContaining("src-tauri/pdfium/pdfium.dll") }),
    ])
  })

  it("reports a build command it cannot follow", () => {
    expect(checkResources({ configs: [windows], tracked, scripts: {}, producers })).toEqual([expect.objectContaining({ rule: "no-build-command" })])
  })
})
