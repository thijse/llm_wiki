import { describe, expect, it } from "vitest"
import { groupThreads, normalizeSubject, renderThread, shortId, slugify, type MailMessage } from "./mail-thread"

function mail(partial: Partial<MailMessage> & Pick<MailMessage, "messageId" | "date">): MailMessage {
  return {
    references: [],
    subject: "Project plan",
    from: { name: "Alex Example", address: "alex@example.com" },
    to: [{ name: "Sam Example", address: "sam@example.com" }],
    cc: [],
    text: "Text",
    links: [],
    attachments: [],
    massSignals: [],
    ...partial,
  }
}

describe("mail threads", () => {
  it("strips reply and forward prefixes from subjects", () => {
    expect(normalizeSubject("RE: Fwd: AW:  Project   plan")).toBe("Project plan")
  })

  it("groups replies with the first mail through References, In-Reply-To or the subject", () => {
    const threads = groupThreads([
      mail({ messageId: "<b@x>", date: "2025-03-02T09:00:00Z", subject: "Re: Project plan", references: ["<a@x>"] }),
      mail({ messageId: "<a@x>", date: "2025-03-01T09:00:00Z" }),
      mail({ messageId: "<c@x>", date: "2025-03-03T09:00:00Z", subject: "RE: Project plan", inReplyTo: "<a@x>" }),
      mail({ messageId: "<d@x>", date: "2025-03-04T09:00:00Z", subject: "Re: Lunch" }),
      mail({ messageId: "<e@x>", date: "2025-03-05T09:00:00Z", subject: "Re: Lunch" }),
      mail({ messageId: "<a@x>", date: "2025-03-01T09:00:00Z" }),
    ])
    expect(threads.map((t) => t.messages.map((m) => m.messageId))).toEqual([
      ["<a@x>", "<b@x>", "<c@x>"],
      ["<d@x>", "<e@x>"],
    ])
  })

  it("renders one file per month with stable names and frontmatter", () => {
    const [thread] = groupThreads([
      mail({ messageId: "<a@x>", date: "2025-03-30T09:00:00Z", links: ["https://github.com/example/repo"] }),
      mail({ messageId: "<b@x>", date: "2025-04-01T10:30:00Z", references: ["<a@x>"], subject: "Re: Project plan" }),
    ])
    const files = renderThread(thread)
    const id = shortId("id:<a@x>")
    expect(files.map((f) => f.path)).toEqual([
      `raw/sources/mail/2025-03/mail-2025-03-project-plan-${id}.md`,
      `raw/sources/mail/2025-04/mail-2025-04-project-plan-${id}.md`,
    ])
    expect(files[0].content).toContain('title: "Mail: Project plan"')
    expect(files[0].content).toContain('  - "<a@x>"')
    expect(files[0].content).toContain("links: \n  - \"https://github.com/example/repo\"")
    expect(files[1].content).toContain("## 2025-04-01 10:30 - Alex Example")
    expect(renderThread(thread)).toEqual(files)
  })

  it("makes readable slugs and short ids", () => {
    expect(slugify("Über-Plan: Q3 / Release!")).toBe("uber-plan-q3-release")
    expect(slugify("!!!")).toBe("mail")
    expect(shortId("a")).toMatch(/^[0-9a-f]{10}$/)
    expect(shortId("a")).not.toBe(shortId("b"))
  })
})
