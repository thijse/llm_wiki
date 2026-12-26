import { runListBuilder } from "@/lib/list-builder"
import { runSourceListLinker } from "@/lib/source-list-linker"
import { AutomationEngine, type WikiDomainEvent } from "@/lib/plugins/automation"
import type { InstalledPluginSummary, PluginSubscriptionSpec, WikiDomainEventType } from "@/lib/plugins/manifest"
import { isRecord, stringParam } from "@/rpc/params"
import type { RpcPeer } from "@/rpc/peer"
import type { PluginRegistry } from "./plugin-registry"
import type { PluginRunner } from "./plugin-runner"

const BUILTIN_INGEST_SUBSCRIPTION: PluginSubscriptionSpec = {
  id: "after-ingest",
  events: ["ingest.completed"],
  command: "run",
  pathPrefixes: [],
  ignoreAuthors: [],
  debounceMs: 2_000,
  minIntervalMs: 5_000,
  useDecisionStep: false,
  enabledByDefault: true,
}

export function createWorkerAutomation(options?: {
  getRegistry?: () => Promise<PluginRegistry>
  getRunner?: () => Promise<PluginRunner>
  debounceMsOverride?: number
}) {
  const engine = new AutomationEngine()
  const subSpec: PluginSubscriptionSpec = options?.debounceMsOverride !== undefined
    ? { ...BUILTIN_INGEST_SUBSCRIPTION, debounceMs: options.debounceMsOverride, minIntervalMs: 0 }
    : BUILTIN_INGEST_SUBSCRIPTION

  engine.registerSubscriber({
    targetId: "list-builder",
    authorId: "librarian:list-builder",
    enabled: true,
    subscriptions: [subSpec],
    execute: async ({ projectPath, trigger }) => {
      const res = await runListBuilder(projectPath, { trigger })
      return { pagesChanged: res.writtenLists }
    },
  })

  engine.registerSubscriber({
    targetId: "source-list-linker",
    authorId: "librarian:source-list-linker",
    enabled: true,
    subscriptions: [subSpec],
    execute: async ({ projectPath, trigger }) => {
      const res = await runSourceListLinker(projectPath, { trigger })
      return { pagesChanged: res.updatedPages }
    },
  })

  const getRunnerFn = options?.getRunner

  const syncPlugins = (plugins: readonly InstalledPluginSummary[]) => {
    for (const item of plugins) {
      const subs = item.manifest.subscriptions ?? []
      const targetId = `plugin:${item.manifest.id}`
      if (subs.length === 0) {
        engine.unregisterSubscriber(targetId)
        continue
      }
      engine.registerSubscriber({
        targetId,
        authorId: targetId,
        enabled: item.enabled,
        subscriptions: subs,
        evaluate: getRunnerFn
          ? async ({ projectPath, events, paths }) => {
              const runner = await getRunnerFn()
              return runner.evaluateEvents(item.manifest.id, projectPath, events, paths)
            }
          : undefined,
        execute: async ({ subscription, projectPath, trigger, input }) => {
          if (!getRunnerFn) return { pagesChanged: 0 }
          const runner = await getRunnerFn()
          const res = await runner.run({
            pluginId: item.manifest.id,
            projectPath,
            command: subscription.command,
            trigger,
            input,
          })
          return {
            pagesChanged: res.stats?.pagesChanged ?? 0,
            stopped: res.state === "stopped",
          }
        },
      })
    }
  }

  return {
    engine,
    syncPlugins,
    async refreshFromRegistry() {
      if (!options?.getRegistry) return
      const reg = await options.getRegistry()
      syncPlugins(reg.list())
    },
  }
}

const DOMAIN_EVENT_TYPES: readonly WikiDomainEventType[] = [
  "source.accepted",
  "ingest.completed",
  "pages.changed",
  "pages.searchable",
  "review.resolved",
  "timer.fired",
]

function isDomainEventType(val: string): val is WikiDomainEventType {
  return DOMAIN_EVENT_TYPES.some((e) => e === val)
}

export function registerAutomationService(
  peer: RpcPeer,
  automation: ReturnType<typeof createWorkerAutomation>,
): void {
  peer.handle("automation.pause", (params) => {
    const targetId = stringParam(params, "targetId")
    const projectPath = stringParam(params, "projectPath")
    automation.engine.pause(targetId, projectPath)
    return { ok: true, paused: true }
  })

  peer.handle("automation.resume", async (params) => {
    const targetId = stringParam(params, "targetId")
    const projectPath = stringParam(params, "projectPath")
    await automation.engine.resume(targetId, projectPath)
    return { ok: true, paused: false }
  })

  peer.handle("automation.isPaused", (params) => {
    const targetId = stringParam(params, "targetId")
    const projectPath = stringParam(params, "projectPath")
    return { paused: automation.engine.isPaused(targetId, projectPath) }
  })

  peer.handle("automation.emit", (params) => {
    const p = isRecord(params) ? params : {}
    const rawType = stringParam(params, "type")
    if (!isDomainEventType(rawType)) {
      throw new Error(`Unknown domain event "${rawType}"`)
    }
    const projectPath = stringParam(params, "projectPath")
    const paths = Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === "string") : undefined
    const author = typeof p.author === "string" ? p.author : undefined
    const event: WikiDomainEvent = {
      type: rawType,
      projectPath,
      paths,
      author,
      chainDepth: typeof p.chainDepth === "number" ? p.chainDepth : 0,
      at: Date.now(),
    }
    automation.engine.emit(event)
    return { ok: true }
  })
}
