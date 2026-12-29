import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import "@/i18n"
import { UpdateBannerContent } from "@/components/layout/update-banner"

const release = { tag_name: "v9.0.0", name: "9.0.0", body: "", html_url: "https://example.org/r", published_at: "" }
const result = { kind: "available" as const, local: "1.0.0", remote: "v9.0.0", release }

describe("UpdateBannerContent", () => {
  it("offers the download without a warning while nothing is running", () => {
    const html = renderToStaticMarkup(<UpdateBannerContent result={result} runningCount={0} />)
    expect(html).toContain("Version 9.0.0 is available")
    expect(html).not.toContain("still working")
    expect(html).not.toContain("Remind me")
  })

  it("warns that installing stops running work and offers a reminder for later", () => {
    const html = renderToStaticMarkup(<UpdateBannerContent result={result} runningCount={2} />)
    expect(html).toContain("2 tasks are still working. Installing now stops them.")
    expect(html).toContain("Remind me when they finish")
    expect(renderToStaticMarkup(<UpdateBannerContent result={result} runningCount={1} />)).toContain(
      "1 task is still working. Installing now stops it.",
    )
  })
})
