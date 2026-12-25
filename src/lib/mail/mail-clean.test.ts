import { describe, expect, it } from "vitest"
import { cleanMailBody, massMailSignals, MAX_BODY_CHARS, redactSecrets } from "./mail-clean"

describe("cleanMailBody", () => {
  it("keeps the mail's own text and drops the quoted earlier mail", () => {
    const raw = "Hi Sam,\r\n\r\nThe draft looks good.\r\n\r\nOn Mon, 3 Mar 2025 at 10:00, Alex Example wrote:\r\n> Here is the draft.\r\n"
    expect(cleanMailBody(raw).text).toBe("Hi Sam,\nThe draft looks good.")
  })

  it("keeps a forwarded mail below the note, marked as forwarded", () => {
    const raw = "See below.\n\n-----Original Message-----\nFrom: Alex Example\nSubject: Plan\n\nThe plan is ready.\n"
    const { text } = cleanMailBody(raw, { forwarded: true })
    expect(text).toContain("See below.")
    expect(text).toContain("[Forwarded]")
    expect(text).toContain("The plan is ready.")
  })

  it("removes disclaimers, signatures, meeting-join blocks and external-mail warnings", () => {
    const raw = [
      "CAUTION: This email originated from outside the organization.",
      "Let's meet on Friday.",
      "________________________________________________________________________________",
      "Microsoft Teams meeting",
      "Join on your computer",
      "________________________________________________________________________________",
      "______________________________",
      "Alex Example",
      "Phone: +1 555 0100 200",
      "This e-mail and any attachments are confidential and intended only for the addressee.",
    ].join("\n")
    expect(cleanMailBody(raw).text).toBe("Let's meet on Friday.")
  })

  it("keeps links to work places in a list and removes other links", () => {
    const raw = "Code: https://github.com/example/repo/pull/7. Lunch menu: https://example.com/menu"
    const { text, links } = cleanMailBody(raw)
    expect(links).toEqual(["https://github.com/example/repo/pull/7"])
    expect(text).not.toContain("http")
  })

  it("hides phone numbers and secrets, and cuts very long mails", () => {
    expect(cleanMailBody("Call me at +31 (0)20 555 0101").text).toBe("Call me at [phone]")
    expect(cleanMailBody("password: hunter2!").text).toBe("password: [secret]")
    const long = cleanMailBody("word ".repeat(MAX_BODY_CHARS)).text
    expect(long.endsWith("[...cut]")).toBe(true)
  })
})

describe("redactSecrets", () => {
  it("hides keys and tokens in their usual forms", () => {
    const text = "key sk-abcdefghijklmnopqrstuvwx and ghp_abcdefghijklmnopqrstuvwxyz0123456789 and Authorization: Bearer abcdefghijklmnopqrstuvwxyz"
    const redacted = redactSecrets(text)
    expect(redacted).not.toMatch(/sk-abc|ghp_abc|Bearer abc/)
    expect(redacted).toContain("Bearer [secret]")
  })
})

describe("massMailSignals", () => {
  it("names the headers of list and machine mail", () => {
    expect(massMailSignals({ "List-Unsubscribe": "<mailto:x>", Precedence: "bulk", "Auto-Submitted": "auto-generated" }))
      .toEqual(["list-unsubscribe", "precedence bulk", "auto-submitted"])
    expect(massMailSignals({ "Auto-Submitted": "no", Subject: "Hello" })).toEqual([])
  })
})
