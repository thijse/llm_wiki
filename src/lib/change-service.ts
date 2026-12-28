/**
 * Change & proposal service (sections 8.5, 10.4, and 16.1):
 * - Direct page writes go through the write gate with version checks and truthful authors.
 * - Proposals ("propose") and discussion notes ("discussion") go to the review queue.
 * - Protected pages, non-owner edits to owned sections, re-reverts, and 7-day flip loops
 *   automatically turn into discussion items instead of overwriting or edit-warring.
 *   The write gate in Rust detects re-reverts and loops for every author; a held write
 *   becomes a discussion here.
 */
import { createDirectory, deleteFile, parseHeldWrite, readFile, writeFile } from "@/commands/fs"
import { withWriteAuthor } from "@/commands/write-context"
import { parseFrontmatter } from "@/lib/frontmatter"
import { extractOwnedSections, isProtectedFromIngest } from "@/lib/owned-sections"
import { normalizePath } from "@/lib/path-utils"
import { reviewIdFor, type ReviewItem } from "@/lib/review-items"
import { reviews } from "@/ports"

export type ChangeMode = "apply" | "propose" | "discussion"

export interface SubmittedChange {
  path: string
  action?: "write" | "delete"
  mode?: ChangeMode
  section?: string
  content?: string
  baseVersion?: string
  reason: string
  evidence?: string[]
}

export interface ChangeReceipt {
  path: string
  outcome: "written" | "unchanged" | "proposed" | "discussion" | "preview"
  reviewId?: string
  note?: string
}

function assertWikiPagePath(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "").trim()
  if (
    !norm.startsWith("wiki/") ||
    norm.split("/").some((p) => p === ".." || p === "" || p === ".llm-wiki")
  ) {
    throw new Error(`Changes may only target pages under wiki/ (got "${relPath}")`)
  }
  return norm
}

function isProtectedFromAuthor(content: string, author: string): boolean {
  if (author === "user" || author === "external") return false
  if (isProtectedFromIngest(content) && /<!--\s*llm-wiki:no-agents\s*-->/i.test(content)) {
    return true
  }
  const { frontmatter } = parseFrontmatter(content)
  const raw = frontmatter?.protected_from
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : []
  const kindPrefix = author.includes(":") ? `${author.split(":")[0]}:*` : ""
  return list.some((entry) => {
    const t = String(entry).trim()
    return t === "all" || t === author || (kindPrefix !== "" && t === kindPrefix)
  })
}

function authorOwnsSection(author: string, sectionKey: string): boolean {
  const owner = sectionKey.split(":")[0] ?? ""
  if (owner === "llm-wiki") return author === "ingest"
  return author === `plugin:${owner}` || author === `librarian:${owner}`
}

function modifiesForeignOwnedSection(
  existingContent: string,
  newContent: string,
  author: string,
): string | null {
  const { sections } = extractOwnedSections(existingContent)
  for (const sec of sections) {
    if (!authorOwnsSection(author, sec.key) && !newContent.includes(sec.block)) {
      return sec.key
    }
  }
  return null
}

async function addReviewEntry(
  projectPath: string,
  type: "suggestion" | "discussion",
  title: string,
  description: string,
  relPath: string,
  evidence?: string[],
): Promise<string> {
  const item: ReviewItem = {
    id: reviewIdFor({ type, title }),
    type,
    title,
    description,
    sourcePath: evidence?.[0],
    affectedPages: [relPath],
    options: [
      { label: "Accept", action: "accept" },
      { label: "Keep current page", action: "dismiss" },
    ],
    resolved: false,
    createdAt: Date.now(),
  }
  await reviews().apply(projectPath, [{ kind: "add", items: [item] }])
  return item.id
}

export async function submitChangeset(options: {
  projectPath: string
  author: string
  runId?: string
  dryRun?: boolean
  defaultMode?: ChangeMode
  changes: readonly SubmittedChange[]
}): Promise<ChangeReceipt[]> {
  const pp = normalizePath(options.projectPath)
  const receipts: ChangeReceipt[] = []

  for (const change of options.changes) {
    const rel = assertWikiPagePath(change.path)
    const reason = change.reason.trim()
    if (!reason) {
      throw new Error(`Change to "${rel}" requires a non-empty reason`)
    }
    const mode: ChangeMode = change.mode ?? options.defaultMode ?? "apply"
    const action = change.action === "delete" ? "delete" : "write"

    if (options.dryRun) {
      receipts.push({ path: rel, outcome: "preview" })
      continue
    }

    if (mode === "discussion") {
      const sectionLabel = change.section ? ` (section ${change.section})` : ""
      const title = `Discussion on ${rel}${sectionLabel}`
      const desc = [
        `Author: ${options.author}`,
        `Reason: ${reason}`,
        change.evidence?.length ? `Evidence: ${change.evidence.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n")
      const reviewId = await addReviewEntry(pp, "discussion", title, desc, rel, change.evidence)
      receipts.push({ path: rel, outcome: "discussion", reviewId })
      continue
    }

    if (mode === "propose") {
      const title = `Proposed ${action} on ${rel} by ${options.author}`
      const desc = [
        `Reason: ${reason}`,
        change.evidence?.length ? `Evidence: ${change.evidence.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n")
      const reviewId = await addReviewEntry(pp, "suggestion", title, desc, rel, change.evidence)
      receipts.push({ path: rel, outcome: "proposed", reviewId })
      continue
    }

    const fullPath = `${pp}/${rel}`
    const existing = await readFile(fullPath).catch(() => null)

    if (existing !== null) {
      if (isProtectedFromAuthor(existing, options.author)) {
        const reviewId = await addReviewEntry(
          pp,
          "discussion",
          `Blocked automated edit on ${rel}`,
          `"${options.author}" wanted to ${action} ${rel}, which is marked protected.\nReason: ${reason}`,
          rel,
          change.evidence,
        )
        receipts.push({
          path: rel,
          outcome: "discussion",
          reviewId,
          note: "Page is protected from automated edits",
        })
        continue
      }

      if (action === "write" && typeof change.content === "string") {
        if (change.content === existing) {
          receipts.push({ path: rel, outcome: "unchanged" })
          continue
        }

        const foreignKey = modifiesForeignOwnedSection(existing, change.content, options.author)
        if (foreignKey) {
          const reviewId = await addReviewEntry(
            pp,
            "discussion",
            `Section ${foreignKey} on ${rel} belongs to another owner`,
            `"${options.author}" wanted to alter owned section "${foreignKey}".\nReason: ${reason}`,
            rel,
            change.evidence,
          )
          receipts.push({
            path: rel,
            outcome: "discussion",
            reviewId,
            note: `Owned section ${foreignKey} may only be edited by its owner`,
          })
          continue
        }
      }
    }

    const who = {
      author: options.author,
      reason,
      evidence: change.evidence,
      run: options.runId,
      baseVersion: change.baseVersion,
    }
    try {
      if (action === "delete") {
        await withWriteAuthor(who, () => deleteFile(fullPath))
      } else {
        if (typeof change.content !== "string") {
          throw new Error(`Write to "${rel}" requires string content`)
        }
        const parentDir = fullPath.split("/").slice(0, -1).join("/")
        await createDirectory(parentDir)
        await withWriteAuthor(who, () => writeFile(fullPath, change.content ?? ""))
      }
    } catch (err) {
      const held = parseHeldWrite(err)
      if (!held) throw err
      const reviewId = await addReviewEntry(
        pp,
        "discussion",
        `Edit conflict (${held.kind}) on ${rel}`,
        `${held.reason}.\nAuthor "${options.author}" gave reason: ${reason}`,
        rel,
        change.evidence,
      )
      receipts.push({ path: rel, outcome: "discussion", reviewId, note: held.reason })
      continue
    }
    receipts.push({ path: rel, outcome: "written" })
  }

  return receipts
}
