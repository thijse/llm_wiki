import { describe, expect, it } from "vitest"
import { requestSettingsSection, takeSettingsSection } from "@/lib/settings-nav"

describe("settings-nav", () => {
  it("hands the requested section to the settings page once", () => {
    expect(takeSettingsSection()).toBeNull()
    requestSettingsSection("scheduled-import")
    expect(takeSettingsSection()).toBe("scheduled-import")
    expect(takeSettingsSection()).toBeNull()
  })
})
