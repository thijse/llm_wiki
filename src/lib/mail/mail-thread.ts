/**
 * Groups mails into conversations and renders each conversation as Markdown source files, one per
 * calendar month, so an older month's file stays the same when the conversation goes on.
 */

export interface MailAddress {
  name: string
  address: string
}

export interface MailAttachment {
  filename: string
  mimeType: string
  size: number
}

export interface MailMessage {
  messageId: string
  inReplyTo?: string
  references: string[]
  subject: string
  from: MailAddress
  to: MailAddress[]
  cc: MailAddress[]
  /** ISO 8601. */
  date: string
  /** The cleaned body. */
  text: string
  links: string[]
  attachments: MailAttachment[]
  /** Signs that the mail went to a list or was sent by a machine (see massMailSignals). */
  massSignals: string[]
}

export interface MailThread {
  key: string
  subject: string
  messages: MailMessage[]
}

export interface RenderedMailFile {
  /** Relative to the project, with forward slashes. */
  path: string
  content: string
}

const SUBJECT_PREFIX = /^\s*((re|fw|fwd|aw|wg|antw|tr|sv|vs|r)\s*(\[\d+\])?\s*:\s*)+/i

export function normalizeSubject(subject: string): string {
  return subject.replace(SUBJECT_PREFIX, "").replace(/\s+/g, " ").trim()
}

/** A short, stable id for a text (FNV-1a, not for security). */
export function shortId(text: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x5bd1e995)
  }
  return ((a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0")).slice(0, 10)
}

export function slugify(text: string, maxLength = 50): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/, "")
  return slug || "mail"
}

/**
 * The conversation a mail belongs to. Replies name the first mail of the conversation in their
 * References header; a reply without those headers falls back to its subject.
 */
export function threadKeyOf(message: MailMessage): string {
  const root = message.references[0] ?? message.inReplyTo
  if (root) return `id:${root}`
  if (SUBJECT_PREFIX.test(message.subject)) return `subject:${normalizeSubject(message.subject).toLowerCase()}`
  return `id:${message.messageId}`
}

/** Groups mails into conversations; a mail seen twice (same Message-ID) counts once. */
export function groupThreads(messages: MailMessage[]): MailThread[] {
  const byId = new Map<string, MailMessage>()
  for (const message of messages) byId.set(message.messageId, message)
  const threads = new Map<string, MailThread>()
  // A subject-only reply joins the conversation of a mail it can be matched to by subject.
  const rootBySubject = new Map<string, string>()
  const sorted = [...byId.values()].sort((x, y) => x.date.localeCompare(y.date))
  for (const message of sorted) {
    let key = threadKeyOf(message)
    if (key.startsWith("subject:")) key = rootBySubject.get(key) ?? key
    const thread = threads.get(key) ?? { key, subject: normalizeSubject(message.subject) || "(no subject)", messages: [] }
    thread.messages.push(message)
    threads.set(key, thread)
    const subjectKey = `subject:${normalizeSubject(message.subject).toLowerCase()}`
    if (!rootBySubject.has(subjectKey)) rootBySubject.set(subjectKey, key)
  }
  return [...threads.values()]
}

function formatAddress(address: MailAddress): string {
  return address.name && address.name !== address.address ? address.name : address.address
}

function yamlString(value: string): string {
  return JSON.stringify(value)
}

function yamlList(values: string[]): string {
  return values.length === 0 ? "[]" : `\n${values.map((v) => `  - ${yamlString(v)}`).join("\n")}`
}

/** One Markdown file per calendar month of the conversation, under `raw/sources/<folder>/<yyyy-mm>/`. */
export function renderThread(thread: MailThread, folder = "mail"): RenderedMailFile[] {
  const byMonth = new Map<string, MailMessage[]>()
  for (const message of thread.messages) {
    const month = message.date.slice(0, 7)
    byMonth.set(month, [...(byMonth.get(month) ?? []), message])
  }
  const id = shortId(thread.key)
  const slug = slugify(thread.subject)
  const files: RenderedMailFile[] = []
  for (const [month, messages] of [...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const people = [...new Set(messages.flatMap((m) => [m.from, ...m.to, ...m.cc]).map(formatAddress).filter(Boolean))]
    const links = [...new Set(messages.flatMap((m) => m.links))]
    const first = messages[0].date
    const last = messages[messages.length - 1].date
    const frontmatter = [
      "---",
      `title: ${yamlString(`Mail: ${thread.subject}`)}`,
      "source: mail",
      `thread: ${yamlString(id)}`,
      `date: ${first.slice(0, 10)}`,
      `period: ${yamlString(`${first.slice(0, 10)}..${last.slice(0, 10)}`)}`,
      `people: ${yamlList(people)}`,
      `message_ids: ${yamlList(messages.map((m) => m.messageId))}`,
      ...(links.length > 0 ? [`links: ${yamlList(links)}`] : []),
      "---",
    ]
    const body = messages.map((m) => {
      const recipients = [...m.to, ...m.cc].map(formatAddress).join(", ")
      const attachments = m.attachments.length > 0
        ? `\n\nAttachments: ${m.attachments.map((a) => a.filename).join(", ")}`
        : ""
      return `## ${m.date.slice(0, 16).replace("T", " ")} - ${formatAddress(m.from)}\n\nTo: ${recipients || "(nobody)"}\n\n${m.text || "(no text)"}${attachments}`
    })
    files.push({
      path: `raw/sources/${folder}/${month}/mail-${month}-${slug}-${id}.md`,
      content: `${frontmatter.join("\n")}\n\n# ${thread.subject}\n\n${body.join("\n\n")}\n`,
    })
  }
  return files
}
