/**
 * A mail body as the wiki should get it: the mail's own text, without the quoted earlier mails,
 * signatures, legal disclaimers, meeting-join blocks, notification footers, secrets and phone numbers.
 * Links are kept in a separate list when they point to places where work lives (code, issues, documents).
 */

export const MAX_BODY_CHARS = 6_000

export interface CleanedBody {
  text: string
  links: string[]
}

const QUOTE_START =
  /^\s*(-----\s*(Original Message|Oorspronkelijk bericht|Ursprüngliche Nachricht)|From:\s|Van:\s|Von:\s|De\s?:\s|On .{5,80} wrote:|Op .{5,80} schreef|Am .{5,80} schrieb|Le .{5,80} a écrit)/im
const FOOTER_START =
  /^\s*(You're subscribed because|You are receiving this|You received this|Unsubscribe\s*$|Privacy Statement\s*$|Reply to this email directly)/im
const CUTS: RegExp[] = [
  // Legal disclaimers, usually at the end.
  /_{10,}\s*The information contained in this (message|e-?mail) may be confidential.*/is,
  /^\s*(This e-?mail (message )?and any attachments? (is|are) (confidential|intended)).*/ims,
  /^[-_=*]{5,}\s*\n\s*Disclaimer\s*:.*/ims,
  // A line of underscores followed within a few lines by contact details: a signature block.
  /^[ \t]*_{20,}[ \t]*\n(?=(?:[^\n]*\n){0,4}[^\n]*(?:Tel\.?\s*:|Phone|Mobile|P\.O\. Box)).*/ims,
  // Notification footers of office tools.
  /^\s*(Go to comment|Why am I receiving this notification|This email is generated through).*/ims,
]
const MEETING_JOIN = /_{20,}\s*Microsoft Teams.*?_{20,}/gs
const LINK = /<?(https?:\/\/[^\s<>]+)>?/g
const WORK_LINK =
  /github\.com\/|gitlab\.|dev\.azure\.com|visualstudio\.com|atlassian\.net\/(browse|wiki)|figma\.com\/(design|file|board|proto)|teams\.microsoft\.com\/l\/message|sharepoint\.com|onedrive|1drv\.ms/
const PHONE = /\+?\d[\d ()-]{8,}\d/g
const INVISIBLE = /\u200b|\u200c|\u200d|\u034f|\u00ad|\ufeff/g
const EXTERNAL_WARNING = /^(Caution|External email|\[EXTERNAL\])\b.{0,40}(originated from outside|external)/i
const WORD = /[\p{L}\p{N}]/u
const HEADER_LINE =
  /^\s*(-{3,}.*-{3,}|(From|Sent|To|Cc|Subject|Date|Van|Verzonden|Aan|Onderwerp|Von|Gesendet|An|Betreff|De|Envoyé|À|Objet)\s?:.*)?\s*$/i

/** Where the header lines at the top of a forwarded mail end. */
function leadingHeaderEnd(text: string): number {
  let offset = 0
  for (const line of text.split("\n")) {
    if (!HEADER_LINE.test(line)) break
    offset += line.length + 1
  }
  return offset
}

const SECRETS: Array<[RegExp, string]> = [
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{20,}\b/g, "[secret]"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, "[secret]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[secret]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[secret]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[secret]"],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/-]{20,}=*/gi, "$1 [secret]"],
  [/\b(password|passwd|pwd|wachtwoord|passwort|api[_ -]?key|secret|token)(\s*[:=]\s*)\S+/gi, "$1$2[secret]"],
]

/** Replaces things that look like passwords, keys and tokens with "[secret]". */
export function redactSecrets(text: string): string {
  let out = text
  for (const [pattern, replacement] of SECRETS) out = out.replace(pattern, replacement)
  return out
}

function firstMatchAfter(text: string, pattern: RegExp, from: number): number {
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`)
  for (const match of text.matchAll(global)) {
    if ((match.index ?? 0) > from) return match.index ?? -1
  }
  return -1
}

function cleanPart(body: string): CleanedBody {
  let text = body.replace(INVISIBLE, "").replace(MEETING_JOIN, "")
  for (const cut of CUTS) text = text.replace(cut, "")
  // A quote header at the very start is the forwarded mail itself: keep it, cut at the next one.
  const headerEnd = Math.max(0, leadingHeaderEnd(text) - 1)
  for (const pattern of [QUOTE_START, FOOTER_START]) {
    const end = firstMatchAfter(text, pattern, headerEnd)
    if (end > 0) text = text.slice(0, end)
  }
  const links: string[] = []
  for (const match of text.matchAll(LINK)) {
    const url = match[1].replace(/[.,;)]+$/, "")
    if (WORK_LINK.test(url) && url.length < 400 && !links.includes(url)) links.push(url)
  }
  text = redactSecrets(text.replace(LINK, "")).replace(PHONE, "[phone]")
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => WORD.test(line) && !EXTERNAL_WARNING.test(line))
  return { text: lines.join("\n"), links }
}

/**
 * Cleans a plain-text mail body. With `forwarded`, the forwarded mail below the first quote header
 * is kept too, marked "[Forwarded]".
 */
export function cleanMailBody(raw: string, options: { forwarded?: boolean } = {}): CleanedBody {
  const body = (raw ?? "").replace(/\r/g, "")
  let { text, links } = cleanPart(body)
  if (options.forwarded) {
    const start = body.search(QUOTE_START)
    if (start > 0) {
      const quoted = cleanPart(body.slice(start))
      if (quoted.text.length > 0) {
        text = `${text}\n\n[Forwarded]\n${quoted.text}`
        links = [...links, ...quoted.links.filter((url) => !links.includes(url))]
      }
    }
  }
  if (text.length > MAX_BODY_CHARS) text = `${text.slice(0, MAX_BODY_CHARS)}\n[...cut]`
  return { text, links }
}

/** Header signs that a mail went to a list or was sent by a machine. */
export function massMailSignals(headers: Record<string, string>): string[] {
  const signals: string[] = []
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    const key = rawKey.trim().toLowerCase()
    const value = rawValue.trim().toLowerCase()
    if (key === "list-unsubscribe" || key === "list-id") signals.push(key)
    else if (key === "precedence" && ["bulk", "list", "junk"].includes(value)) signals.push(`precedence ${value}`)
    else if (key === "auto-submitted" && value !== "no") signals.push("auto-submitted")
  }
  return [...new Set(signals)]
}
