/**
 * Parsing of the requests for the shared content services (changes, sources, readiness).
 * Plugins and outside programs (through the HTTP API) send the same shapes, so both use
 * these functions. They check the shape and the paths; the services check the rest.
 */
import type { ChangeMode, SubmittedChange } from "@/lib/change-service"
import type { DataClass } from "@/lib/platform-services"
import type { SourceSubmissionRecord } from "@/lib/source-submission"
import { isRecord } from "@/rpc/params"
import { RpcError, RpcErrorCode } from "@/rpc/peer"

/** Creates an "invalid request" error with the given message for the caller. */
function invalid(message: string): RpcError {
  return new RpcError(RpcErrorCode.InvalidRequest, message)
}

/** Keeps only the text items of a list; returns undefined when the value is not a list. */
function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : undefined
}

/** A project-relative path to project content (wiki/, raw/, purpose.md, schema.md), cleaned up. */
export function assertSafeProjectRelPath(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "").trim()
  if (
    !norm ||
    /^[a-zA-Z]:/.test(norm) ||
    norm.split("/").some((p) => p === ".." || p === "" || p === ".llm-wiki")
  ) {
    throw invalid(`Unsafe project path "${relPath}"`)
  }
  const allowed =
    norm.startsWith("wiki/") ||
    norm.startsWith("raw/") ||
    norm === "purpose.md" ||
    norm === "schema.md"
  if (!allowed) {
    throw invalid(`Path "${norm}" is outside allowed project content`)
  }
  return norm
}

/** Returns the change mode when it is "apply", "propose" or "discussion", otherwise undefined. */
function parseMode(value: unknown): ChangeMode | undefined {
  return value === "apply" || value === "propose" || value === "discussion" ? value : undefined
}

/**
 * The `changes` array of a `changes.submit` request. With `proposeOnly`, every change
 * becomes a proposal or a discussion note, never a direct write.
 */
export function parseSubmittedChanges(raw: unknown, proposeOnly = false): SubmittedChange[] {
  if (!Array.isArray(raw)) throw invalid('changes.submit requires a "changes" array')
  return raw.map((item) => {
    if (!isRecord(item) || typeof item.path !== "string") {
      throw invalid("Each change must include a path")
    }
    const rel = assertSafeProjectRelPath(item.path)
    const reason = typeof item.reason === "string" ? item.reason.trim() : ""
    if (!reason) throw invalid(`Change to "${rel}" requires a non-empty reason`)
    const mode = proposeOnly
      ? item.mode === "discussion" ? "discussion" : "propose"
      : parseMode(item.mode)
    return {
      path: rel,
      action: item.action === "delete" ? "delete" : "write",
      mode,
      section: typeof item.section === "string" ? item.section : undefined,
      content: typeof item.content === "string" ? item.content : undefined,
      baseVersion: typeof item.baseVersion === "string" ? item.baseVersion : undefined,
      reason,
      evidence: stringList(item.evidence),
    }
  })
}

/** The default mode of a `changes.submit` request. */
export function parseDefaultChangeMode(value: unknown, proposeOnly = false): ChangeMode {
  if (proposeOnly) return "propose"
  return value === "propose" || value === "discussion" ? value : "apply"
}

/** Returns the data class when it is "public", "internal" or "restricted", otherwise undefined. */
function parseDataClass(value: unknown): DataClass | undefined {
  return value === "public" || value === "internal" || value === "restricted" ? value : undefined
}

/** The `records` array of a `sources.submit` request. */
export function parseSourceRecords(raw: unknown): SourceSubmissionRecord[] {
  if (!Array.isArray(raw)) throw invalid('sources.submit requires a "records" array')
  return raw.map((item, idx) => {
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.title !== "string" ||
      typeof item.content !== "string"
    ) {
      throw invalid(`sources.submit record[${idx}] requires id, title, and content`)
    }
    return {
      id: item.id,
      title: item.title,
      content: item.content,
      date: typeof item.date === "string" ? item.date : undefined,
      relativePath: typeof item.relativePath === "string" ? item.relativePath : undefined,
      dataClass: parseDataClass(item.dataClass),
      tags: stringList(item.tags),
      people: stringList(item.people),
      projects: stringList(item.projects),
    }
  })
}

/** The listing and deletion options of a `sources.submit` request. */
export function parseSourceBatchOptions(p: Record<string, unknown>) {
  return {
    checkpoint: typeof p.checkpoint === "string" ? p.checkpoint : undefined,
    listingMode: p.listingMode === "full" ? ("full" as const) : ("cursor" as const),
    completeListing: p.completeListing === true,
    deletedIds: stringList(p.deletedIds),
    presentIds: stringList(p.presentIds),
    confirmLargeDelete: p.confirmLargeDelete === true,
  }
}

/** The `paths` array of a `wiki.readiness` request, cleaned up. */
export function parseReadinessPaths(raw: unknown): string[] {
  return (stringList(raw) ?? []).map((rp) => assertSafeProjectRelPath(rp))
}
