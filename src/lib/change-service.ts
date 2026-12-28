/**
 * Change & proposal service (sections 8.5, 10.4, and 16.1):
 * - Direct page writes go through the write gate with version checks and truthful authors.
 * - Proposals ("propose") and discussion notes ("discussion") go to the review queue.
 * - Protected pages, non-owner edits to owned sections, re-reverts, and 7-day flip loops
 *   automatically turn into discussion items instead of overwriting or edit-warring.
 */
import { getChangeRecords, type ChangeRecord } from "@/commands/change-records"
import { createDirectory, deleteFile, readFile, writeFile } from "@/commands/fs"
import { withWriteAuthor } from "@/commands/write-context"
import { parseFrontmatter } from "@/lib/frontmatter"
import { extractOwnedSections, isProtectedFromIngest } from "@/lib/owned-sections"
import { getFileStem, normalizePath } from "@/lib/path-utils"
import { contentVersionHex } from "@/lib/platform-services"
import { reviewIdFor, type ReviewItem } from "@/lib/review-items"
import { reviews, settings } from "@/ports"

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000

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

/**
 * Checks change records for re-revert (undoing a different author's latest edit)
 * or a flip loop (bouncing between two versions more than twice within 7 days).
 */
export function detectEditConflictPattern(
  recordsNewestFirst: readonly ChangeRecord[],
  author: string,
  proposedVersion: string,
  nowMs = Date.now(),
): { kind: "re-revert" | "loop"; reason: string } | null {
  if (recordsNewestFirst.length >= 2) {
    const latest = recordsNewestFirst[0]
    const previous = recordsNewestFirst[1]
    if (
      latest &&
      previous &&
      latest.author !== author &&
      previous.version &&
      previous.version === proposedVersion &&
      latest.version !== proposedVersion
    ) {
      return {
        kind: "re-revert",
        reason: `"${author}" tried to revert a change just made by "${latest.author}"`,
      }
    }
  }

  const cutoff = nowMs - SEVEN_DAYS_MS
  const recent = recordsNewestFirst.filter((r) => {
    const t = Date.parse(r.time)
    return Number.isFinite(t) && t >= cutoff && Boolean(r.version)
  })
  if (recent.length >= 4) {
    const distinct = new Set(recent.slice(0, 5).map((r) => r.version))
    if (distinct.size <= 2 && distinct.has(proposedVersion)) {
      return {
        kind: "loop",
        reason: `Page flipped between two versions ${recent.length} times this week`,
      }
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

        const records = await getChangeRecords(pp, fullPath).catch(() => [])
        const nextVer = await contentVersionHex(change.content)
        const pattern = detectEditConflictPattern(records, options.author, nextVer)
        if (pattern) {
          const reviewId = await addReviewEntry(
            pp,
            "discussion",
            `Edit conflict (${pattern.kind}) on ${rel}`,
            `${pattern.reason}.\nAuthor "${options.author}" gave reason: ${reason}`,
            rel,
            change.evidence,
          )
          receipts.push({
            path: rel,
            outcome: "discussion",
            reviewId,
            note: pattern.reason,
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
    receipts.push({ path: rel, outcome: "written" })

    // Keep the vector store in sync for every page written or deleted via submitChangeset.
    try {
      const embCfg = settings().embeddingConfig
      if (embCfg?.enabled) {
        const { embedPage, removePageEmbedding, wikiPageIdFromPath } = await import("@/lib/embedding")
        const pageId = wikiPageIdFromPath(pp, fullPath)
        if (action === "delete") {
          await removePageEmbedding(pp, pageId)
        } else if (typeof change.content === "string") {
          const parsed = parseFrontmatter(change.content)
          const title = typeof parsed.frontmatter?.title === "string" && parsed.frontmatter.title.trim()
            ? parsed.frontmatter.title.trim()
            : getFileStem(rel)
          await embedPage(pp, pageId, title, change.content, embCfg)
        }
      }
    } catch {
      // Vector re-indexing is best-effort; never fail a committed wiki write.
    }
  }

  return receipts
}
