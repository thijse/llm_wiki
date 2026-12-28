import { describe, expect, it } from "vitest"
import {
  resolveInitialActivitySubsection,
  usesGlobalSettingsSaveBar,
} from "./activity-settings-section"

describe("activity-settings-section helpers", () => {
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
