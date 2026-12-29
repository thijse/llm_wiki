/**
 * The worker's content calls for outside programs, such as the local HTTP API and the MCP server.
 * They can submit page changes and source files and ask whether the wiki is ready, using the same
 * services as plugins.
 *
 * Every call must name an author of the form "api:<client>". The author is checked here so that
 * outside programs cannot pose as a plugin or the user.
 */
import { submitChangeset } from "@/lib/change-service"
import { getWikiReadiness } from "@/lib/platform-services"
import {
  parseDefaultChangeMode,
  parseReadinessPaths,
  parseSourceBatchOptions,
  parseSourceRecords,
  parseSubmittedChanges,
} from "@/lib/service-requests"
import { parseRepeatKey, repeatKeys } from "@/lib/repeat-keys"
import { getSourceSubmissionStatus, submitSourceBatch } from "@/lib/source-submission"
import { isRecord, stringParam } from "@/rpc/params"
import type { RpcPeer } from "@/rpc/peer"
import { RpcError, RpcErrorCode } from "@/rpc/peer"

/** Authors from outside are `api:<client>`; the Rust core builds and checks the name. */
function apiAuthor(params: unknown): string {
  const author = stringParam(params, "author")
  if (!/^api:[A-Za-z0-9._-]{1,40}$/.test(author)) {
    throw new RpcError(RpcErrorCode.InvalidRequest, `Author "${author}" is not an API author`)
  }
  return author
}

/** The importer id of an outside program: its client name, so its sources and checkpoints stay apart. */
function importerIdFor(author: string): string {
  return author.replace(/^api:/, "api-")
}

/**
 * The content services for outside programs (the HTTP API and MCP): the same changes,
 * sources and readiness services plugins use, with an `api:<client>` author.
 */
export function registerContentService(peer: RpcPeer): void {
  peer.handle("changes.submit", async (params) => {
    const p = isRecord(params) ? params : {}
    return {
      results: await submitChangeset({
        projectPath: stringParam(params, "projectPath"),
        author: apiAuthor(params),
        dryRun: p.dryRun === true,
        defaultMode: parseDefaultChangeMode(p.defaultMode),
        changes: parseSubmittedChanges(p.changes),
      }),
    }
  })

  peer.handle("sources.submit", async (params) => {
    const p = isRecord(params) ? params : {}
    const author = apiAuthor(params)
    const records = parseSourceRecords(p.records)
    if (p.dryRun === true) {
      return {
        receipts: records.map((r) => ({ id: r.id, path: r.relativePath ?? r.id, status: "unchanged" })),
        deletedPaths: [],
        heldDeletions: [],
        warnings: [],
      }
    }
    const projectPath = stringParam(params, "projectPath")
    const key = parseRepeatKey(p.idempotencyKey)
    // Dry runs return above, so a key here always belongs to a real submission.
    return repeatKeys.runOnce(projectPath, `sources.submit:${author}`, key, () =>
      submitSourceBatch({
        projectPath,
        importerId: importerIdFor(author),
        author,
        records,
        ...parseSourceBatchOptions(p),
      }),
    )
  })

  peer.handle("sources.status", async (params) =>
    getSourceSubmissionStatus({
      projectPath: stringParam(params, "projectPath"),
      pathOrId: stringParam(params, "path"),
      importerId: importerIdFor(apiAuthor(params)),
    }),
  )

  peer.handle("wiki.readiness", async (params) =>
    getWikiReadiness(
      stringParam(params, "projectPath"),
      parseReadinessPaths(isRecord(params) ? params.paths : undefined),
    ),
  )
}
