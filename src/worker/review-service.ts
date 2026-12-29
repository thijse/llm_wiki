/**
 * The worker's calls for the review list, the items that wait for the user to approve or dismiss
 * them. The worker is the only program that writes a project's review file, so changes that
 * arrive at the same time do not overwrite each other.
 */
import { loadReviewItems, saveReviewItems } from "@/lib/persist"
import { applyReviewOps, type ReviewItem, type ReviewOp } from "@/lib/review-items"
import { normalizePath } from "@/lib/path-utils"
import { scorePendingReviews } from "@/lib/review-scorer"
import { applyProposedChange } from "@/lib/change-service"
import type { RpcPeer } from "@/rpc/peer"
import { RpcError } from "@/rpc/peer"
import { isRecord, stringParam } from "@/rpc/params"
import type { Publish } from "./ports"

/** JSON-RPC "invalid params". */
const INVALID_PARAMS = -32602
const ID_KINDS = new Set(["resolve", "unresolve", "dismiss"])

export interface ReviewApplyResult {
  items: ReviewItem[]
  notFound: string[]
}

/** Tells whether a value is a list that contains only text. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string")
}

/** Checks the shape of the operations; the items inside `add` come from the app's own code. */
export function parseReviewOps(value: unknown): ReviewOp[] {
  if (!Array.isArray(value)) throw new RpcError(INVALID_PARAMS, 'Parameter "ops" must be an array')
  return value.map((op, index) => {
    const bad = (why: string) => new RpcError(INVALID_PARAMS, `Review operation ${index}: ${why}`)
    if (!isRecord(op) || typeof op.kind !== "string") throw bad("missing kind")
    if (ID_KINDS.has(op.kind) && !isStringArray(op.ids)) throw bad('"ids" must be a list of strings')
    if (op.kind === "resolve" && op.action !== undefined && typeof op.action !== "string") {
      throw bad('"action" must be a string')
    }
    if (op.kind === "add" && !Array.isArray(op.items)) throw bad('"items" must be a list')
    if (op.kind === "setAiScores" && !Array.isArray(op.scores)) throw bad('"scores" must be a list')
    if (op.kind === "prunePages" && (typeof op.projectPath !== "string" || !isStringArray(op.deletedPaths))) {
      throw bad('"projectPath" and "deletedPaths" are required')
    }
    if (!ID_KINDS.has(op.kind) && !["add", "clearResolved", "setAiScores", "prunePages"].includes(op.kind)) {
      throw bad(`unknown kind "${op.kind}"`)
    }
    return op as unknown as ReviewOp
  })
}

/**
 * The worker is the only writer of each project's `.llm-wiki/review.json`. Changes for one project
 * run one after another, each reading the file, so no change is lost; after a change the new list
 * is published as `reviews.changed`.
 */
export function createReviewService(publish: Publish) {
  const chains = new Map<string, Promise<unknown>>()

  function apply(projectPath: string, ops: ReviewOp[]): Promise<ReviewApplyResult> {
    const key = normalizePath(projectPath).toLowerCase()
    const previous = chains.get(key) ?? Promise.resolve()
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        const result = applyReviewOps(await loadReviewItems(projectPath), ops)
        if (result.changed) {
          await saveReviewItems(projectPath, result.items)
          publish("reviews.changed", { projectPath, items: result.items })
          if (ops.some((op) => op.kind === "resolve" || op.kind === "dismiss")) {
            publish("review.resolved", { projectPath })
          }
        }
        return { items: result.items, notFound: result.notFound }
      })
    chains.set(key, run)
    run
      .finally(() => {
        if (chains.get(key) === run) chains.delete(key)
      })
      .catch(() => undefined)
    return run
  }

  /** Reads the list after the changes already asked for. */
  async function list(projectPath: string): Promise<ReviewItem[]> {
    await chains.get(normalizePath(projectPath).toLowerCase())?.catch(() => undefined)
    return loadReviewItems(projectPath)
  }

  return { apply, list }
}

export type ReviewService = ReturnType<typeof createReviewService>

/** Registers the "reviews.*" calls that change, load and score the review items of a project. */
export function registerReviewService(peer: RpcPeer, service: ReviewService): void {
  peer.handle("reviews.apply", (params) =>
    service.apply(stringParam(params, "projectPath"), parseReviewOps(isRecord(params) ? params.ops : undefined)),
  )
  peer.handle("reviews.load", async (params) => ({ items: await loadReviewItems(stringParam(params, "projectPath")) }))
  peer.handle("reviews.score", async (params) => {
    const projectPath = stringParam(params, "projectPath")
    const ids = isRecord(params) && Array.isArray(params.ids) ? new Set(params.ids.filter((id) => typeof id === "string")) : null
    const unscored = (await service.list(projectPath)).filter(
      (item) => !item.resolved && item.aiScore === undefined && (!ids || ids.has(item.id)),
    )
    return scorePendingReviews(projectPath, unscored)
  })
  // Uses the proposal stored in review.json, never one sent by the caller.
  peer.handle("reviews.applyProposal", async (params) => {
    const projectPath = stringParam(params, "projectPath")
    const id = stringParam(params, "id")
    const item = (await service.list(projectPath)).find((candidate) => candidate.id === id)
    if (!item?.proposedChange) throw new RpcError(INVALID_PARAMS, `Review item "${id}" has no proposed change`)
    if (item.resolved) throw new RpcError(INVALID_PARAMS, `Review item "${id}" is already resolved`)
    await applyProposedChange(projectPath, item.proposedChange)
    await service.apply(projectPath, [{ kind: "resolve", ids: [id], action: "Applied" }])
    return { applied: true, path: item.proposedChange.path }
  })
}
