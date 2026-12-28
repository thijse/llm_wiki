import { describe, expect, it } from "vitest"
import {
  groupActivityNavigation,
  resolveInitialActivitySubsection,
  usesGlobalSettingsSaveBar,
  type ActivityNavigationItem,
} from "./activity-settings-section"

describe("activity-settings-section helpers", () => {
  const navigation: ActivityNavigationItem[] = [
    { id: "plugin:zeta", name: "Zeta", origin: "plugin", type: "connector" },
    { id: "lint", name: "Check", origin: "builtin", type: "maintenance" },
    { id: "plugin:alpha", name: "Alpha", origin: "plugin", type: "librarian" },
    { id: "scheduled-import", name: "Import", origin: "builtin", type: "connector" },
    { id: "plugin:beta", name: "Beta", origin: "plugin", type: "connector" },
  ]

  it("groups by origin and sorts each group by type, then name, without changing input", () => {
    const original = [...navigation]
    expect(groupActivityNavigation(navigation, "origin", "type", "en").map((group) => ({
      id: group.id,
      ids: group.items.map((item) => item.id),
    }))).toEqual([
      { id: "builtin", ids: ["scheduled-import", "lint"] },
      { id: "plugin", ids: ["plugin:beta", "plugin:zeta", "plugin:alpha"] },
    ])
    expect(navigation).toEqual(original)
  })

  it("groups built-in and plugin activities together by type without empty groups", () => {
    const groups = groupActivityNavigation(navigation, "type", "type", "en")
    expect(groups.map((group) => group.id)).toEqual(["connector", "librarian", "maintenance"])
    expect(groups[0].items.map((item) => item.id)).toEqual([
      "plugin:beta", "scheduled-import", "plugin:zeta",
    ])
    expect(groups.flatMap((group) => group.items)).toHaveLength(navigation.length)
  })

  it("allows name sorting independently of grouping, with numeric name order", () => {
    expect(groupActivityNavigation(navigation, "origin", "name", "en")[1].items.map((item) => item.name))
      .toEqual(["Alpha", "Beta", "Zeta"])
    const numbered = [
      { ...navigation[0], id: "plugin:10" as const, name: "Import 10" },
      { ...navigation[0], id: "plugin:2" as const, name: "Import 2" },
    ]
    expect(groupActivityNavigation(numbered, "type", "name", "en")[0].items.map((item) => item.name))
      .toEqual(["Import 2", "Import 10"])
    expect(groupActivityNavigation([], "origin", "type", "en")).toEqual([])
  })

  it("routes deep-links and legacy section names to the right Activity subsection", () => {
    expect(resolveInitialActivitySubsection(null, null)).toBe("ingest")
    expect(resolveInitialActivitySubsection("source-watch", null)).toBe("source-folder")
    expect(resolveInitialActivitySubsection("activity", "source-folder")).toBe("source-folder")
    expect(resolveInitialActivitySubsection("scheduled-import", null)).toBe("scheduled-import")
    expect(resolveInitialActivitySubsection("plugins", null)).toBe("manage-plugins")
    expect(resolveInitialActivitySubsection("plugins", "outlook-mail")).toBe("plugin:outlook-mail")
    expect(resolveInitialActivitySubsection("activity", "lint")).toBe("lint")
    expect(resolveInitialActivitySubsection("activity", "people-name-resolver")).toBe("people-name-resolver")
    expect(resolveInitialActivitySubsection("activity", "plugin:teams-chats")).toBe("plugin:teams-chats")
    expect(resolveInitialActivitySubsection("activity", "teams-people")).toBe("plugin:teams-people")
  })

  it("shows the global settings save bar only for draft-backed Activity subsections", () => {
    expect(usesGlobalSettingsSaveBar("source-folder")).toBe(true)
    expect(usesGlobalSettingsSaveBar("ingest")).toBe(true)
    expect(usesGlobalSettingsSaveBar("scheduled-import")).toBe(true)
    expect(usesGlobalSettingsSaveBar("lint")).toBe(false)
    expect(usesGlobalSettingsSaveBar("list-builder")).toBe(false)
    expect(usesGlobalSettingsSaveBar("plugin:outlook-mail")).toBe(false)
    expect(usesGlobalSettingsSaveBar("manage-plugins")).toBe(false)
  })
})
