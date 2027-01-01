/**
 * Shared Attachment & Shared-File Preprocessor (`AttachmentStore`).
 *
 * - Blocks HR/compensation/appraisal files before reading or ingesting.
 * - Tidies `NaN` cells in CSV/tabular text, strips HTML tags into readable text,
 *   and truncates oversized text attachments safely.
 * - Describes images >= 12 KB via the `vision` role (`describeImageWithModelRole`),
 *   dropping `DECORATIVE` logos, email signature banners, and tiny icons.
 * - Caches processed attachment summaries in `.llm-wiki/staging/attachments/`.
 */
import * as path from "node:path"
import { createHash } from "node:crypto"
import {
  createDirectory,
  deleteFile,
  fileExists,
  readFile,
  writeFileAtomic,
  writeFileBase64,
} from "@/commands/fs"
import { DEFAULT_IMAGE_PROMPT, loadAttachmentRules, matchesAnyPattern } from "@/lib/attachment-rules"
import { normalizePath } from "@/lib/path-utils"
import { describeImageWithModelRole, type DataClass } from "@/lib/platform-services"

const MIN_MEANINGFUL_IMAGE_BYTES = 12 * 1024
const MAX_ATTACHMENT_TEXT_CHARS = 12_000

const BLOCKED_FILENAME_RE =
  /\b(?:salary|salaries|compensation|payroll|bonus|appraisal|performance[-_ ]review|pip[-_ ]plan|disciplinary|termination|severance|medical[-_ ]leave|passport|ssn|tax[-_ ]return)\b/i

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"])

/** Formats the app's own document reader turns into text (same list as Rust `read_file`). */
const DOCUMENT_EXTENSIONS = new Set([
  ".pdf", ".doc", ".docx", ".docm", ".ppt", ".pptx", ".pptm", ".xls", ".xlsx", ".xlsm", ".xlsb",
  ".odt", ".ods", ".odp", ".rtf",
])

/**
 * Writes the attachment to a temporary file in the attachment cache, reads it with the
 * app's document reader, and removes the file again. Returns "" when the reader fails.
 */
async function extractDocumentText(projectPath: string, ext: string, base64: string): Promise<string> {
  const hash = createHash("sha256").update(base64).digest("hex").slice(0, 20)
  const dir = `${normalizePath(projectPath)}/.llm-wiki/staging/attachments/docs`
  const textCache = `${dir}/${hash}.txt`
  if (await fileExists(textCache).catch(() => false)) {
    return readFile(textCache).catch(() => "")
  }
  const tmp = `${dir}/${hash}${ext}`
  await createDirectory(dir)
  await writeFileBase64(tmp, base64)
  let text = ""
  try {
    text = await readFile(tmp, { extractImages: false })
  } catch (err) {
    console.warn(`[attachments] Could not read ${ext} attachment:`, err instanceof Error ? err.message : err)
  } finally {
    // The document reader also leaves its own text copy in `.cache/` next to the file.
    for (const leftover of [tmp, `${dir}/.cache/${hash}${ext}.txt`]) {
      if (!(await fileExists(leftover).catch(() => false))) continue
      await deleteFile(leftover).catch((err: unknown) => {
        console.warn("[attachments] Could not remove temporary file:", err instanceof Error ? err.message : err)
      })
    }
  }
  if (text.trim()) await writeFileAtomic(textCache, text)
  return text
}

export interface AttachmentInput {
  name: string
  mimeType?: string
  base64?: string
  textContent?: string
  sizeBytes?: number
  dataClass?: DataClass
}

export interface ProcessedAttachment {
  name: string
  keep: boolean
  kind: "text" | "image" | "skipped"
  summary?: string
  reason?: string
}

/** Where the cached result for an attachment is stored, named after a short hash of its key. */
function attachmentCachePath(projectPath: string, key: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 20)
  return `${normalizePath(projectPath)}/.llm-wiki/staging/attachments/${hash}.json`
}

/** True when the file name suggests sensitive personnel or pay data, so the attachment is never read. */
export function isBlockedSensitiveAttachmentName(fileName: string): boolean {
  return BLOCKED_FILENAME_RE.test(path.basename(fileName))
}

/** Removes `NaN` values and Windows line endings from table text such as CSV. */
export function tidyTabularText(text: string): string {
  return text
    .replace(/\bNaN\b/g, "")
    .replace(/,{2,}/g, (m) => ",".repeat(m.length))
    .replace(/\r\n/g, "\n")
    .trim()
}

/**
 * Turns HTML into plain text: drops styles, scripts and tags, keeps line breaks at block ends,
 * and decodes a few common character codes.
 */
export function stripHtmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * Decides whether an attachment is worth keeping and turns it into text. Images are described by
 * the vision model (results are cached on disk); small or decorative images and empty files are skipped.
 */
export async function processAttachment(
  projectPath: string,
  att: AttachmentInput,
): Promise<ProcessedAttachment> {
  const rules = await loadAttachmentRules(projectPath)
  const baseName = path.basename(att.name)
  if (isBlockedSensitiveAttachmentName(att.name) || matchesAnyPattern(baseName, rules.blockedNamePatterns)) {
    return {
      name: att.name,
      keep: false,
      kind: "skipped",
      reason: "Blocked sensitive HR/compensation filename",
    }
  }

  const ext = path.extname(att.name).toLowerCase()
  const isImage = IMAGE_EXTENSIONS.has(ext) || Boolean(att.mimeType?.startsWith("image/"))

  if (isImage) {
    if (!att.base64) {
      return { name: att.name, keep: false, kind: "skipped", reason: "No image bytes" }
    }
    if (matchesAnyPattern(baseName, rules.decorativeNamePatterns)) {
      return { name: att.name, keep: false, kind: "skipped", reason: "Decorative image by its file name" }
    }
    const cleanB64 = att.base64.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "")
    const estimatedBytes = att.sizeBytes ?? Math.floor((cleanB64.length * 3) / 4)
    if (estimatedBytes < MIN_MEANINGFUL_IMAGE_BYTES) {
      return {
        name: att.name,
        keep: false,
        kind: "skipped",
        reason: `Image smaller than ${MIN_MEANINGFUL_IMAGE_BYTES / 1024} KB (likely icon/signature)`,
      }
    }

    // A changed prompt is part of the key, so the image is described again; with the default prompt the key
    // stays as before, so descriptions cached by earlier versions are still used.
    const keyHash = createHash("sha256")
    if (rules.imagePrompt !== DEFAULT_IMAGE_PROMPT) keyHash.update(rules.imagePrompt)
    const cacheKey = keyHash.update(cleanB64).digest("hex")
    const cacheFile = attachmentCachePath(projectPath, cacheKey)
    if (await fileExists(cacheFile).catch(() => false)) {
      try {
        const cached = JSON.parse(await readFile(cacheFile)) as ProcessedAttachment
        return { ...cached, name: att.name }
      } catch {
        // Recompute on corrupt cache.
      }
    }

    let result: ProcessedAttachment
    try {
      const desc = await describeImageWithModelRole({
        projectPath,
        imageBase64: cleanB64,
        mimeType: att.mimeType ?? (ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/png"),
        prompt: rules.imagePrompt,
        dataClass: att.dataClass ?? "internal",
      })
      if (/^DECORATIVE\b/i.test(desc.text.trim())) {
        result = {
          name: att.name,
          keep: false,
          kind: "skipped",
          reason: "Decorative image (logo/signature/divider)",
        }
      } else {
        result = {
          name: att.name,
          keep: true,
          kind: "image",
          summary: desc.text.trim(),
        }
      }
    } catch (err) {
      result = {
        name: att.name,
        keep: false,
        kind: "skipped",
        reason: err instanceof Error ? err.message : String(err),
      }
    }

    await createDirectory(`${normalizePath(projectPath)}/.llm-wiki/staging/attachments`)
    await writeFileAtomic(cacheFile, `${JSON.stringify(result, null, 2)}\n`).catch(() => {})
    return result
  }

  // Text / CSV / HTML / Markdown / JSON attachments
  let rawText = att.textContent ?? ""
  if (!rawText && att.base64) {
    const cleanB64 = att.base64.replace(/\s+/g, "")
    if (ext === ".txt" || ext === ".md" || ext === ".csv" || ext === ".json" || ext === ".html" || ext === ".htm") {
      rawText = Buffer.from(cleanB64, "base64").toString("utf8")
    } else if (DOCUMENT_EXTENSIONS.has(ext)) {
      rawText = await extractDocumentText(projectPath, ext, cleanB64)
    }
  }
  if (!rawText.trim()) {
    return {
      name: att.name,
      keep: false,
      kind: "skipped",
      reason: "Unsupported binary or empty attachment",
    }
  }

  let cleaned = rawText
  if (ext === ".html" || ext === ".htm") cleaned = stripHtmlToText(cleaned)
  if (ext === ".csv" || ext === ".tsv") cleaned = tidyTabularText(cleaned)
  cleaned = cleaned.trim().slice(0, MAX_ATTACHMENT_TEXT_CHARS)

  return {
    name: att.name,
    keep: true,
    kind: "text",
    summary: cleaned,
  }
}
