/**
 * The worker's calls for the built-in librarians, the helpers that tidy the wiki: the list
 * builder, the source list linker, the people name resolver and the hub review.
 *
 * It runs them on request, one run at a time, and also handles the people resolver's settings,
 * rule files and review decisions and the triage inbox.
 */
import { runHubReview } from "@/lib/hub-maintenance"
import { runListBuilder } from "@/lib/list-builder"
import {
  applyPeopleReviewDecision,
  getPeopleResolverSnapshot,
  runPeopleNameResolver,
  savePeopleResolverConfig,
  type PeopleReviewDecision,
} from "@/lib/people-name-resolver"
import {
  PEOPLE_CONFIG_FILE_HEADER,
  PEOPLE_RULES_FILE_HEADER,
  DEFAULT_PEOPLE_RESOLVER_CONFIG,
  readPeopleResolverConfigFileText,
  readPeopleRulesFileText,
  savePeopleResolverConfigFileText,
  savePeopleRulesFileText,
} from "@/lib/people-rules"
import { stringifyCommentedJson } from "@/lib/commented-json"
import { parseRepeatKey, repeatKeys } from "@/lib/repeat-keys"
import { runSourceListLinker } from "@/lib/source-list-linker"
import {
  getTriageInboxItems,
  resolveTriageInboxItem,
  type TriageResolutionAction,
} from "@/lib/triage-inbox-service"
import type { RpcPeer } from "@/rpc/peer"
import { isRecord, stringParam } from "@/rpc/params"

export type LibrarianId = "list-builder" | "source-list-linker" | "people-name-resolver" | "hub-review" | "all"

let activeController: AbortController | null = null

/** Asks the librarian run in progress to stop; does nothing when no run is active. */
export function stopLibrarian(): void {
  activeController?.abort()
}

/**
 * Runs one librarian, or all rule-based ones, on a project and returns their results.
 * Throws when another librarian run is still in progress.
 */
export async function runLibrarians(
  projectPath: string,
  id: LibrarianId = "all",
  trigger?: string,
): Promise<{
  listBuilder?: Awaited<ReturnType<typeof runListBuilder>>
  sourceListLinker?: Awaited<ReturnType<typeof runSourceListLinker>>
  peopleNameResolver?: Awaited<ReturnType<typeof runPeopleNameResolver>>
  hubReview?: Awaited<ReturnType<typeof runHubReview>>
}> {
  if (activeController) {
    throw new Error("A librarian run is already in progress")
  }
  const controller = new AbortController()
  activeController = controller
  try {
    const out: {
      listBuilder?: Awaited<ReturnType<typeof runListBuilder>>
      sourceListLinker?: Awaited<ReturnType<typeof runSourceListLinker>>
      peopleNameResolver?: Awaited<ReturnType<typeof runPeopleNameResolver>>
      hubReview?: Awaited<ReturnType<typeof runHubReview>>
    } = {}
    if (id === "list-builder" || id === "all") {
      out.listBuilder = await runListBuilder(projectPath, { signal: controller.signal, trigger })
    }
    if (id === "source-list-linker" || id === "all") {
      out.sourceListLinker = await runSourceListLinker(projectPath, { signal: controller.signal, trigger })
    }
    if (id === "people-name-resolver" || id === "all") {
      out.peopleNameResolver = await runPeopleNameResolver(projectPath, { signal: controller.signal, trigger })
    }
    // Not part of "all": it calls the heavy model, so it only runs when asked for by name.
    if (id === "hub-review") {
      out.hubReview = await runHubReview(projectPath, { trigger })
    }
    return out
  } finally {
    activeController = null
  }
}

/** Built-in rule-based librarians run in the worker while it is on. */
export function registerLibrarianService(peer: RpcPeer): void {
  peer.handle("librarians.run", (params) => {
    const rawId = isRecord(params) && typeof params.id === "string" ? params.id : "all"
    const id: LibrarianId =
      rawId === "list-builder" ||
      rawId === "source-list-linker" ||
      rawId === "people-name-resolver" ||
      rawId === "hub-review"
        ? rawId
        : "all"
    const trigger = isRecord(params) && typeof params.trigger === "string" ? params.trigger : undefined
    const projectPath = stringParam(params, "projectPath")
    const key = parseRepeatKey(isRecord(params) ? params.idempotencyKey : undefined)
    return repeatKeys.runOnce(projectPath, `librarians.run:${id}`, key, () => runLibrarians(projectPath, id, trigger))
  })
  peer.handle("librarians.stop", () => {
    stopLibrarian()
    return { ok: true }
  })
  peer.handle("librarians.getPeopleSnapshot", (params) => {
    return getPeopleResolverSnapshot(stringParam(params, "projectPath"))
  })
  peer.handle("librarians.savePeopleConfig", (params) => {
    const p = isRecord(params) ? params : {}
    const cfg = isRecord(p.config) ? p.config : {}
    return savePeopleResolverConfig(stringParam(params, "projectPath"), cfg)
  })
  peer.handle("librarians.applyPeopleDecision", (params) => {
    const p = isRecord(params) ? params : {}
    if (!isRecord(p.decision) || typeof p.decision.kind !== "string") {
      throw new Error('librarians.applyPeopleDecision requires a "decision" object')
    }
    return applyPeopleReviewDecision(
      stringParam(params, "projectPath"),
      p.decision as unknown as PeopleReviewDecision,
    )
  })
  peer.handle("librarians.readPeopleFile", async (params) => {
    const projectPath = stringParam(params, "projectPath")
    const fileId = stringParam(params, "fileId")
    if (fileId === "people-rules") {
      return {
        text: await readPeopleRulesFileText(projectPath),
        defaultText: stringifyCommentedJson(
          { version: 1, rules: [] },
          { defaultHeader: PEOPLE_RULES_FILE_HEADER },
        ),
      }
    }
    if (fileId === "people-resolver-config") {
      return {
        text: await readPeopleResolverConfigFileText(projectPath),
        defaultText: stringifyCommentedJson(DEFAULT_PEOPLE_RESOLVER_CONFIG, {
          defaultHeader: PEOPLE_CONFIG_FILE_HEADER,
        }),
      }
    }
    throw new Error(`Unknown people file "${fileId}"`)
  })
  peer.handle("librarians.savePeopleFile", async (params) => {
    const projectPath = stringParam(params, "projectPath")
    const fileId = stringParam(params, "fileId")
    const text = stringParam(params, "text")
    if (fileId === "people-rules") {
      const saved = await savePeopleRulesFileText(projectPath, text)
      return { text: saved.text }
    }
    if (fileId === "people-resolver-config") {
      const saved = await savePeopleResolverConfigFileText(projectPath, text)
      return { text: saved.text }
    }
    throw new Error(`Unknown people file "${fileId}"`)
  })
  peer.handle("triage.listInbox", (params) => {
    return getTriageInboxItems(stringParam(params, "projectPath"))
  })
  peer.handle("triage.resolve", (params) => {
    const p = isRecord(params) ? params : {}
    const actionRaw = p.action
    const action: TriageResolutionAction =
      actionRaw === "work-low" || actionRaw === "personal" || actionRaw === "skip"
        ? actionRaw
        : "work-high"
    return resolveTriageInboxItem(
      stringParam(params, "projectPath"),
      stringParam(params, "pluginId"),
      stringParam(params, "itemId"),
      action,
    )
  })
}
