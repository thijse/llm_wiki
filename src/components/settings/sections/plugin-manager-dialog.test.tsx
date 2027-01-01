import { describe, expect, it } from "vitest"
import type { InstalledPluginSummary } from "@/lib/plugins/manifest"
import { filterPlugins } from "./plugin-manager-dialog"

const plugin = (id: string, name: string, enabled: boolean, disabledProjects?: string[]) =>
  ({ manifest: { id, name }, enabled, disabledProjects }) as unknown as InstalledPluginSummary

describe("filterPlugins", () => {
  const plugins = [
    plugin("zed", "Zed", true),
    plugin("off", "Alpha", false),
    plugin("here", "Mail 10", true, ["C:/Wiki/Demo"]),
    plugin("two", "Mail 2", true),
  ]

  it("sorts all plugins by name in numeric order", () => {
    expect(filterPlugins(plugins, "all", "C:/Wiki/Demo", "en").map((p) => p.manifest.id)).toEqual(["off", "two", "here", "zed"])
  })

  it("counts a plugin switched off for the open project as off", () => {
    expect(filterPlugins(plugins, "on", "C:/Wiki/Demo", "en").map((p) => p.manifest.id)).toEqual(["two", "zed"])
    expect(filterPlugins(plugins, "off", "C:/Wiki/Demo", "en").map((p) => p.manifest.id)).toEqual(["off", "here"])
  })

  it("only looks at the app-wide switch without a project", () => {
    expect(filterPlugins(plugins, "off", undefined, "en").map((p) => p.manifest.id)).toEqual(["off"])
  })
})
