import { runListBuilder } from "@/lib/list-builder"
import { runPeopleNameResolver } from "@/lib/people-name-resolver"
import { runSourceListLinker } from "@/lib/source-list-linker"
import { AutomationEngine, hasActivityCycle, type WikiDomainEvent } from "@/lib/plugins/automation"
import type { InstalledPluginSummary, PluginSubscriptionSpec, WikiDomainEventType } from "@/lib/plugins/manifest"
import { isRecord, stringParam } from "@/rpc/params"
import type { RpcPeer } from "@/rpc/peer"
import type { ActivityTriggerConfig, PluginRegistry } from "./plugin-registry"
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

function mergeSubscriptionsWithTrigger(
  baseSubs: readonly PluginSubscriptionSpec[],
  override: ActivityTriggerConfig | undefined,
  debounceMs: number,
): PluginSubscriptionSpec[] {
  let out = [...baseSubs]
  if (override?.everyMinutes !== undefined) {
    out = out.filter((s) => !s.events.includes("timer.fired"))
    if (override.everyMinutes > 0) {
      out.push({
        id: "user-timer",
        events: ["timer.fired"],
        command: "run",
        pathPrefixes: [],
        ignoreAuthors: [],
        debounceMs: 0,
        minIntervalMs: 0,
        everySeconds: override.everyMinutes * 60,
        useDecisionStep: false,
        enabledByDefault: true,
      })
    }
  }
  if (override?.afterActivities !== undefined) {
    out = out.filter((s) => !s.events.includes("activity.completed"))
    if (override.afterActivities.length > 0) {
      out.push({
        id: "user-after-activities",
        events: ["activity.completed"],
        command: "run",
        pathPrefixes: [],
        ignoreAuthors: [],
        afterActivities: [...override.afterActivities],
        debounceMs,
        minIntervalMs: 0,
        useDecisionStep: false,
        enabledByDefault: true,
      })
    }
  }
  return out
}

function extractEffectiveTrigger(subs: readonly PluginSubscriptionSpec[]): ActivityTriggerConfig {
  let everyMinutes: number | undefined
  const afterSet = new Set<string>()
  for (const s of subs) {
    if (!s.enabledByDefault) continue
    if (s.events.includes("timer.fired") && s.everySeconds && s.everySeconds > 0) {
      everyMinutes = Math.max(1, Math.round(s.everySeconds / 60))
    }
    if (s.events.includes("activity.completed")) {
      for (const a of s.afterActivities ?? []) {
        if (a && a !== "*") afterSet.add(a)
      }
    }
  }
  return {
    everyMinutes,
    afterActivities: afterSet.size > 0 ? Array.from(afterSet) : [],
  }
}

export function createWorkerAutomation(options?: {
  getRegistry?: () => Promise<PluginRegistry>
  getRunner?: () => Promise<PluginRunner>
  debounceMsOverride?: number
}) {
  const engine = new AutomationEngine()
  const debounceMs = options?.debounceMsOverride ?? 500
  const subSpec: PluginSubscriptionSpec = options?.debounceMsOverride !== undefined
    ? { ...BUILTIN_INGEST_SUBSCRIPTION, debounceMs: options.debounceMsOverride, minIntervalMs: 0 }
    : BUILTIN_INGEST_SUBSCRIPTION

  let cachedPlugins: InstalledPluginSummary[] = []
  let cachedTriggers: Record<string, ActivityTriggerConfig> = {}
  const effectiveByTarget = new Map<string, ActivityTriggerConfig>()

  const registerBuiltins = (triggers: Record<string, ActivityTriggerConfig>) => {
    const listSubs = mergeSubscriptionsWithTrigger([subSpec], triggers["list-builder"], debounceMs)
    effectiveByTarget.set("list-builder", extractEffectiveTrigger(listSubs))
    engine.registerSubscriber({
      targetId: "list-builder",
      authorId: "librarian:list-builder",
      enabled: true,
      subscriptions: listSubs,
      execute: async ({ projectPath, trigger }) => {
        const res = await runListBuilder(projectPath, { trigger })
        return { pagesChanged: res.writtenLists }
      },
    })

    const linkerSubs = mergeSubscriptionsWithTrigger([subSpec], triggers["source-list-linker"], debounceMs)
    effectiveByTarget.set("source-list-linker", extractEffectiveTrigger(linkerSubs))
    engine.registerSubscriber({
      targetId: "source-list-linker",
      authorId: "librarian:source-list-linker",
      enabled: true,
      subscriptions: linkerSubs,
      execute: async ({ projectPath, trigger }) => {
        const res = await runSourceListLinker(projectPath, { trigger })
        return { pagesChanged: res.updatedPages }
      },
    })

    const peopleSubs = mergeSubscriptionsWithTrigger([], triggers["people-name-resolver"], debounceMs)
    effectiveByTarget.set("people-name-resolver", extractEffectiveTrigger(peopleSubs))
    engine.registerSubscriber({
      targetId: "people-name-resolver",
      authorId: "librarian:people-name-resolver",
      enabled: true,
      subscriptions: peopleSubs,
      execute: async ({ projectPath, trigger }) => {
        const res = await runPeopleNameResolver(projectPath, { trigger })
        return { pagesChanged: res.updatedPages }
      },
    })
  }

  registerBuiltins({})

  const getRunnerFn = options?.getRunner

  const syncPlugins = (
    plugins: readonly InstalledPluginSummary[],
    triggers: Record<string, ActivityTriggerConfig> = cachedTriggers,
  ) => {
    cachedPlugins = [...plugins]
    cachedTriggers = { ...triggers }
    registerBuiltins(cachedTriggers)

    for (const item of plugins) {
      const targetId = `plugin:${item.manifest.id}`
      const baseSubs = item.manifest.subscriptions ?? []
      const subs = mergeSubscriptionsWithTrigger(baseSubs, cachedTriggers[targetId], debounceMs)
      effectiveByTarget.set(targetId, extractEffectiveTrigger(subs))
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
    getEffectiveTriggers(): Record<string, ActivityTriggerConfig> {
      const out: Record<string, ActivityTriggerConfig> = {}
      for (const [k, v] of effectiveByTarget.entries()) out[k] = v
      return out
    },
    async refreshFromRegistry() {
      if (!options?.getRegistry) return
      const reg = await options.getRegistry()
      const triggers = await reg.getAutomationTriggers()
      syncPlugins(reg.list(), triggers)
    },
    async setTrigger(targetId: string, config: ActivityTriggerConfig) {
      if (!options?.getRegistry) {
        throw new Error("Plugin registry is not available")
      }
      const proposedAfter = config.afterActivities ?? []
      if (proposedAfter.length > 0) {
        const edges = engine.afterEdgesByTarget()
        edges.delete(targetId)
        if (hasActivityCycle(targetId, proposedAfter, edges)) {
          throw new Error("That trigger would create a loop between activities.")
        }
      }
      const reg = await options.getRegistry()
      const updated = await reg.setAutomationTrigger(targetId, config)
      syncPlugins(cachedPlugins.length > 0 ? cachedPlugins : reg.list(), updated)
      return this.getEffectiveTriggers()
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
  "activity.completed",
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

  peer.handle("automation.getTriggers", async () => {
    await automation.refreshFromRegistry()
    return automation.getEffectiveTriggers()
  })

  peer.handle("automation.setTrigger", async (params) => {
    const p = isRecord(params) ? params : {}
    const targetId = stringParam(params, "targetId")
    const everyMinutes = typeof p.everyMinutes === "number" ? p.everyMinutes : 0
    const afterActivities = Array.isArray(p.afterActivities)
      ? p.afterActivities.filter((x): x is string => typeof x === "string")
      : []
    return automation.setTrigger(targetId, { everyMinutes, afterActivities })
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
    const activity = typeof p.activity === "string" ? p.activity : undefined
    const visitedActivities = Array.isArray(p.visitedActivities)
      ? p.visitedActivities.filter((x): x is string => typeof x === "string")
      : undefined
    const event: WikiDomainEvent = {
      type: rawType,
      projectPath,
      paths,
      author,
      activity,
      visitedActivities,
      chainDepth: typeof p.chainDepth === "number" ? p.chainDepth : 0,
      at: Date.now(),
    }
    automation.engine.emit(event)
    return { ok: true }
  })
}
