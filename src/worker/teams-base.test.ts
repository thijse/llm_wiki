import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  buildChatSourceRecords,
  mergeConversation,
  parseTeamsChatsArray,
  processSharedFiles,
  selectTouchedWeeks,
  type TeamsConversation,
} from "../../examples/plugins/shared/teams-base"

function msg(id: string, createdUtc: string, body: string) {
  return { id, senderName: "Sara Lind", createdUtc, body }
}

describe("teams-base parsing", () => {
  it("keeps the channel chat type", () => {
    const [chat] = parseTeamsChatsArray([
      { id: "channel:t:c", chatType: "channel", topic: "Team / General", messages: [msg("1", "2026-11-02T09:00:00Z", "Hello")] },
    ])
    expect(chat.chatType).toBe("channel")
  })

  it("parses nested replies and shared files", () => {
    const [chat] = parseTeamsChatsArray([
      {
        id: "c1",
        chatType: "group",
        messages: [
          {
            ...msg("1", "2026-11-02T09:00:00Z", "Root post"),
            attachments: [{ name: "plan.docx", contentUrl: "https://example.org/plan.docx" }],
            replies: [{ id: "1a", senderName: "Jan Jansen", createdDateTime: "2026-11-02T10:00:00Z", body: "A reply" }],
          },
        ],
      },
    ])
    expect(chat.messages[0].replies?.[0].body).toBe("A reply")
    expect(chat.messages[0].attachments?.[0].name).toBe("plan.docx")
  })
})

describe("teams-base shared files", () => {
  it("uses a synced local copy before trying a download, and shows the text in the weekly file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "teams-shared-"))
    await fs.mkdir(path.join(dir, "Project"), { recursive: true })
    await fs.writeFile(path.join(dir, "Project", "plan.docx"), "local bytes")
    const download = vi.fn(async () => ({ base64: "eA==" }))
    const process = vi.fn(async (att: { name: string; base64?: string }) => ({
      keep: true,
      summary: `Text of ${att.name} (${Buffer.from(att.base64 ?? "", "base64").toString()})`,
    }))
    const chats: TeamsConversation[] = [
      {
        id: "c1",
        chatType: "group",
        participants: [],
        messages: [
          {
            ...msg("1", "2026-11-02T09:00:00Z", "See file"),
            attachments: [
              { name: "plan.docx", contentUrl: "https://example.org/plan.docx" },
              { name: "other.pdf", contentUrl: "https://example.org/other.pdf" },
            ],
          },
        ],
      },
    ]
    const [out] = await processSharedFiles(chats, { localFolders: [dir], download, process })
    expect(out.messages[0].attachments?.[0].summary).toBe("Text of plan.docx (local bytes)")
    expect(download).toHaveBeenCalledTimes(1)
    expect(out.messages[0].attachments?.[1].summary).toBe("Text of other.pdf (x)")
    const [record] = await buildChatSourceRecords([out], { digestMaxMessages: 0, dataClass: "internal" })
    expect(record.content).toContain("#### Shared file: plan.docx")
    await fs.rm(dir, { recursive: true, force: true })
  })
})

describe("teams-base cache merge", () => {
  const cached: TeamsConversation = {
    id: "c1",
    chatType: "group",
    participants: ["Sara Lind"],
    messages: [msg("1", "2026-11-02T09:00:00Z", "Monday note"), msg("2", "2026-11-03T09:00:00Z", "Tuesday note")],
  }
  const fresh: TeamsConversation = {
    id: "c1",
    chatType: "group",
    participants: ["Jan Jansen"],
    messages: [msg("3", "2026-11-04T09:00:00Z", "Wednesday note")],
  }

  it("rebuilds a touched week from all cached messages", async () => {
    const merged = mergeConversation(cached, fresh)
    expect(merged.messages.map((m) => m.id)).toEqual(["1", "2", "3"])
    const render = selectTouchedWeeks([merged], [fresh])
    const records = await buildChatSourceRecords(render, { digestMaxMessages: 0, dataClass: "internal" })
    expect(records).toHaveLength(1)
    expect(records[0].content).toContain("Monday note")
    expect(records[0].content).toContain("Wednesday note")
  })

  it("leaves weeks without fresh messages out", () => {
    const old: TeamsConversation = { ...cached, id: "c2", messages: [msg("9", "2026-10-05T09:00:00Z", "Old week")] }
    const render = selectTouchedWeeks([mergeConversation(cached, fresh), old], [fresh])
    expect(render.map((c) => c.id)).toEqual(["c1"])
  })
})
