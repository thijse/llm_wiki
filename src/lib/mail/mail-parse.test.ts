import { describe, expect, it } from "vitest"
import { htmlToText, parseEml } from "./mail-parse"

const EML = [
  "Message-ID: <reply-1@example.com>",
  "In-Reply-To: <root-1@example.com>",
  "References: <root-1@example.com> <middle-1@example.com>",
  'From: "Alex Example" <Alex@Example.com>',
  "To: Sam Example <sam@example.com>, Team: Kim <kim@example.com>;",
  "Cc: lee@example.com",
  "Subject: RE: Release plan",
  "Date: Tue, 4 Mar 2025 10:15:00 +0100",
  "List-Id: <team.example.com>",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b1"',
  "",
  "--b1",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "The release moves to Friday. Details: https://github.com/example/repo/issues/12",
  "",
  "On Mon, 3 Mar 2025 at 09:00, Sam Example wrote:",
  "> When is the release?",
  "--b1",
  'Content-Type: text/csv; name="dates.csv"',
  'Content-Disposition: attachment; filename="dates.csv"',
  "",
  "date,item",
  "--b1--",
  "",
].join("\r\n")

describe("parseEml", () => {
  it("reads headers, addresses, the cleaned body and attachments", async () => {
    const mail = await parseEml(EML, "file.eml")
    expect(mail).toMatchObject({
      messageId: "<reply-1@example.com>",
      inReplyTo: "<root-1@example.com>",
      references: ["<root-1@example.com>", "<middle-1@example.com>"],
      subject: "RE: Release plan",
      from: { name: "Alex Example", address: "alex@example.com" },
      date: "2025-03-04T09:15:00.000Z",
      text: "The release moves to Friday. Details:",
      links: ["https://github.com/example/repo/issues/12"],
      massSignals: ["list-id"],
    })
    expect(mail.to.map((a) => a.address)).toEqual(["sam@example.com", "kim@example.com"])
    expect(mail.cc.map((a) => a.address)).toEqual(["lee@example.com"])
    expect(mail.attachments).toEqual([expect.objectContaining({ filename: "dates.csv", mimeType: "text/csv" })])
  })

  it("names a mail without Message-ID after the file, and reads HTML-only mail", async () => {
    const mail = await parseEml(
      "From: a@example.com\r\nSubject: Hi\r\nContent-Type: text/html\r\n\r\n<p>Hello&nbsp;there</p><p>Second</p>",
      "mail-7.eml",
    )
    expect(mail.messageId).toBe("<mail-7.eml>")
    expect(mail.text).toBe("Hello there\nSecond")
  })
})

describe("htmlToText", () => {
  it("keeps line breaks and link targets, and drops styles", () => {
    expect(htmlToText('<style>p{}</style><p>A <a href="https://x.example">link</a></p>line<br>two'))
      .toBe("A link <https://x.example>\nline\ntwo")
  })
})
