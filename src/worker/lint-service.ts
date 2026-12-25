import { normalizeLintConfig, type LintConfig } from "@/lib/lint-config"
import { lintPass, stopLintPass } from "@/lib/lint-pass"
import type { RpcPeer } from "@/rpc/peer"
import { isRecord, stringParam } from "@/rpc/params"

function configParam(params: unknown): LintConfig | undefined {
  const config = isRecord(params) && isRecord(params.config) ? params.config : null
  if (!config) return undefined
  return normalizeLintConfig({
    ignoreOrphan: config.ignoreOrphan === true,
    ignoreNoOutlinks: config.ignoreNoOutlinks === true,
    ignorePages: Array.isArray(config.ignorePages) ? config.ignorePages.filter((page): page is string => typeof page === "string") : [],
  })
}

/** Lint passes run in the worker while it is on. */
export function registerLintService(peer: RpcPeer): void {
  peer.handle("lint.run", (params) =>
    lintPass(stringParam(params, "projectPath"), {
      config: configParam(params),
      semantic: isRecord(params) && params.semantic === true,
      trigger: isRecord(params) && typeof params.trigger === "string" ? params.trigger : undefined,
    }),
  )
  peer.handle("lint.stop", () => {
    stopLintPass()
    return { ok: true }
  })
}
