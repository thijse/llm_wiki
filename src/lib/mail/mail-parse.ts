/** Reads one mail file (.eml, the standard format most mail programs can save or export). */
import PostalMime from "postal-mime"
import { cleanMailBody, massMailSignals } from "./mail-clean"
import type { MailAddress, MailMessage } from "./mail-thread"

interface ParsedAddress {
  name?: string
  address?: string
  group?: ParsedAddress[]
}

function addresses(list: ParsedAddress[] | ParsedAddress | undefined): MailAddress[] {
  const items = Array.isArray(list) ? list : list ? [list] : []
  return items.flatMap((item) =>
    item.group ? addresses(item.group) : [{ name: (item.name ?? "").trim(), address: (item.address ?? "").trim().toLowerCase() }],
  )
}

function messageIds(value: string | undefined): string[] {
  return (value ?? "").match(/<[^<>\s]+>/g) ?? []
}

/** Plain text from an HTML body, for mails that have no text part. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 \uE000$1\uE001")
    .replace(/<[^>]+>/g, "")
    .replace(/\uE000/g, "<")
    .replace(/\uE001/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
}

/**
 * Parses and cleans one mail. `fallbackId` names the mail when it has no Message-ID header
 * (use something stable, such as the file's name).
 */
export async function parseEml(content: ArrayBuffer | Uint8Array | string, fallbackId: string): Promise<MailMessage> {
  const email = await PostalMime.parse(content)
  const headers: Record<string, string> = {}
  for (const header of email.headers ?? []) headers[header.key] = header.value
  const subject = (email.subject ?? "").trim()
  const forwarded = /^\s*(fw|fwd|wg|tr)\s*:/i.test(subject)
  const body = email.text?.trim() ? email.text : htmlToText(email.html ?? "")
  const cleaned = cleanMailBody(body, { forwarded })
  const date = email.date ? new Date(email.date) : null
  const inReplyTo = messageIds(email.inReplyTo)[0]
  return {
    messageId: messageIds(email.messageId)[0] ?? `<${fallbackId}>`,
    ...(inReplyTo ? { inReplyTo } : {}),
    references: messageIds(email.references),
    subject,
    from: addresses(email.from as ParsedAddress | undefined)[0] ?? { name: "", address: "" },
    to: addresses(email.to as ParsedAddress[] | undefined),
    cc: addresses(email.cc as ParsedAddress[] | undefined),
    date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : new Date(0).toISOString(),
    text: cleaned.text,
    links: cleaned.links,
    attachments: (email.attachments ?? [])
      .filter((a) => a.disposition !== "inline")
      .map((a) => ({
        filename: a.filename ?? "attachment",
        mimeType: a.mimeType ?? "application/octet-stream",
        size: typeof a.content === "string" ? a.content.length : a.content.byteLength,
      })),
    massSignals: massMailSignals(headers),
  }
}
