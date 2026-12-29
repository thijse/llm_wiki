/**
 * Change & proposal service (sections 8.5, 10.4, and 16.1):
 * - Direct page writes go through the write gate with version checks and truthful authors.
 * - Proposals ("propose") and discussion notes ("discussion") go to the review queue.
 * - Protected pages, non-owner edits to owned sections, re-reverts, and 7-day flip loops
 *   automatically turn into discussion items instead of overwriting or edit-warring.
 *   The write gate in Rust detects re-reverts and loops for every automated author, per owned
 *   section and frontmatter field; a held write becomes a discussion here.
 */
import { createDirectory, deleteFile, parseHeldWrite, readFile, writeFile } from "@/commands/fs"
import { textVersion, withWriteAuthor } from "@/commands/write-context"
import { parseFrontmatter } from "@/lib/frontmatter"
import { extractOwnedSections, isProtectedFromIngest } from "@/lib/owned-sections"
import { getFileStem, normalizePath } from "@/lib/path-utils"
import { APPLY_PROPOSAL_ACTION } from "@/lib/review-actions"
import { reviewIdFor, type ProposedChange, type ReviewItem } from "@/lib/review-items"
import { reviews, settings } from "@/ports"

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

/** Cleans up a page path and throws unless it points inside wiki/, so a change cannot reach other folders or the app's own .llm-wiki folder. */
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

/** Tells whether a page blocks edits by this automated author, through a no-agents marker or its protected_from list. The user is never blocked. */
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

/** Tells whether the author owns an owned section: llm-wiki sections belong to ingest, others to the plugin or librarian named in the key. */
function authorOwnsSection(author: string, sectionKey: string): boolean {
  const owner = sectionKey.split(":")[0] ?? ""
  if (owner === "llm-wiki") return author === "ingest"
  return author === `plugin:${owner}` || author === `librarian:${owner}` || author === `maintenance:${owner}`
}

/** Returns the key of the first owned section that another author owns and that the new content does not keep unchanged, or null if there is none. */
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

/** Adds a suggestion or discussion item to the review queue and returns its id. A suggestion can carry the change the user may apply. */
async function addReviewEntry(
  projectPath: string,
  type: "suggestion" | "discussion",
  title: string,
  description: string,
  relPath: string,
  evidence?: string[],
  proposedChange?: ProposedChange,
): Promise<string> {
  const item: ReviewItem = {
    id: reviewIdFor({ type, title }),
    type,
    title,
    description,
    sourcePath: evidence?.[0],
    affectedPages: [relPath],
    options: proposedChange
      ? [
        { label: "Apply change", action: APPLY_PROPOSAL_ACTION },
        { label: "Keep current page", action: "dismiss" },
      ]
      : [{ label: "Mark as settled", action: "dismiss" }],
    resolved: false,
    createdAt: Date.now(),
    ...(proposedChange ? { proposedChange } : {}),
  }
  await reviews().apply(projectPath, [{ kind: "add", items: [item] }])
  return item.id
}

/**
 * Applies a proposal the user accepted. The change is written as its original author (so the
 * page history stays truthful), with the version the proposal was based on: if the page changed
 * since, nothing is written and an error explains why.
 */
export async function applyProposedChange(projectPath: string, change: ProposedChange): Promise<void> {
  const pp = normalizePath(projectPath)
  const rel = assertWikiPagePath(change.path)
  const fullPath = `${pp}/${rel}`
  const who = {
    author: change.author,
    activity: change.activity,
    reason: `${change.reason} (proposal accepted by the user)`,
    evidence: change.evidence,
    baseVersion: change.baseVersion,
  }
  if (change.action === "delete") {
    await withWriteAuthor(who, () => deleteFile(fullPath))
    return
  }
  if (typeof change.content !== "string") throw new Error(`The proposal for "${rel}" has no content`)
  await createDirectory(fullPath.split("/").slice(0, -1).join("/"))
  await withWriteAuthor(who, () => writeFile(fullPath, change.content ?? ""))
}

/** Handles a list of page changes from one author: each is written, sent to review as a proposal or discussion, or only previewed, and a receipt is returned per change. */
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
      const current = await readFile(`${pp}/${rel}`).catch(() => null)
      const reviewId = await addReviewEntry(pp, "suggestion", title, desc, rel, change.evidence, {
        path: rel,
        action,
        content: change.content,
        baseVersion: change.baseVersion ?? (current === null ? undefined : await textVersion(current)),
        author: options.author,
        reason,
        evidence: change.evidence,
      })
      receipts.push({ path: rel, outcome: "proposed", reviewId })
      continue
    }

    const fullPath = `${pp}/${rel}`
    const existing = await readFile(fullPath).catch(() => {
      /* no file yet: this change creates the page */
      return null
    })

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
