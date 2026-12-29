/**
 * Runs the automatic activities in the background worker. It registers the built-in librarians
 * (list builder, source list linker, people name resolver and the weekly hub review) and every
 * installed plugin with the automation engine, which starts them when wiki events or timers fire.
 *
 * It also answers the window's "automation.*" calls, for example to pause or resume an activity
 * or to change when it runs. Trigger settings and run state are saved through the plugin registry.
 */
import { runHubReview } from "@/lib/hub-maintenance"
import { runListBuilder } from "@/lib/list-builder"
import { normalizePath } from "@/lib/path-utils"
import { runPeopleNameResolver } from "@/lib/people-name-resolver"
import { runSourceListLinker } from "@/lib/source-list-linker"
import {
  AutomationEngine,
  createMemoryAutomationStateStore,
  hasActivityCycle,
  type AutomationStateStore,
  type WikiDomainEvent,
} from "@/lib/plugins/automation"
import type { InstalledPluginSummary, PluginSubscriptionSpec, WikiDomainEventType } from "@/lib/plugins/manifest"
import {
  buildSubscriptionsFromTrigger,
  extractTriggerFromSubscriptions,
  mergeEffectiveTrigger,
  normalizeActivityTriggerConfig,
  type ActivityTriggerConfig,
  type ActivityTriggerRuntimeState,
} from "@/lib/plugins/trigger-schedule"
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

const HUB_REVIEW_WEEKLY: PluginSubscriptionSpec = {
  id: "weekly-hub-review",
  events: ["timer.fired"],
  command: "run",
  pathPrefixes: [],
  ignoreAuthors: [],
  debounceMs: 0,
  minIntervalMs: 0,
  everySeconds: 7 * 24 * 3600,
  useDecisionStep: false,
  enabledByDefault: true,
}

/**
 * Creates the automation engine with the built-in librarians and returns helpers to sync plugins and triggers.
 * Until the plugin registry is loaded, run state is kept in memory only.
 */
export function createWorkerAutomation(options?: {
  getRegistry?: () => Promise<PluginRegistry>
  getRunner?: () => Promise<PluginRunner>
  debounceMsOverride?: number
  now?: () => number
}) {
  const fallbackStore = createMemoryAutomationStateStore()
  let boundRegistryStore: AutomationStateStore | null = null
  const delegatingStore: AutomationStateStore = {
    get: (targetId, projectPath) =>
      boundRegistryStore ? boundRegistryStore.get(targetId, projectPath) : fallbackStore.get(targetId, projectPath),
    update: (targetId, projectPath, updater) =>
      boundRegistryStore
        ? boundRegistryStore.update(targetId, projectPath, updater)
        : fallbackStore.update(targetId, projectPath, updater),
  }

  const nowFn = options?.now ?? (() => Date.now())
  const engine = new AutomationEngine({ stateStore: delegatingStore, now: nowFn })
  const debounceMs = options?.debounceMsOverride ?? 500
  const subSpec: PluginSubscriptionSpec = options?.debounceMsOverride !== undefined
    ? { ...BUILTIN_INGEST_SUBSCRIPTION, debounceMs: options.debounceMsOverride, minIntervalMs: 0 }
    : BUILTIN_INGEST_SUBSCRIPTION

  let cachedPlugins: InstalledPluginSummary[] = []
  let cachedTriggers: Record<string, ActivityTriggerConfig> = {}
  const effectiveByTarget = new Map<string, ActivityTriggerConfig>()
  const startupEmittedProjects = new Set<string>()

  const registerBuiltins = (triggers: Record<string, ActivityTriggerConfig>) => {
    const builtinDefs: Array<{
      id: string
      authorId: string
      baseSubs: PluginSubscriptionSpec[]
      run: (projectPath: string, trigger: string) => Promise<number>
    }> = [
      {
        id: "list-builder",
        authorId: "librarian:list-builder",
        baseSubs: [subSpec],
        run: async (projectPath, trigger) => (await runListBuilder(projectPath, { trigger })).writtenLists,
      },
      {
        id: "source-list-linker",
        authorId: "librarian:source-list-linker",
        baseSubs: [subSpec],
        run: async (projectPath, trigger) => (await runSourceListLinker(projectPath, { trigger })).updatedPages,
      },
      {
        id: "people-name-resolver",
        authorId: "librarian:people-name-resolver",
        baseSubs: [],
        run: async (projectPath, trigger) => (await runPeopleNameResolver(projectPath, { trigger })).updatedPages,
      },
      {
        id: "hub-review",
        authorId: "librarian:hub-review",
        // Uses the heavy model, so weekly rather than after every ingest.
        baseSubs: [HUB_REVIEW_WEEKLY],
        run: async (projectPath, trigger) => {
          await runHubReview(projectPath, { trigger })
          return 0
        },
      },
    ]

    for (const def of builtinDefs) {
      const baseTrigger = extractTriggerFromSubscriptions(def.baseSubs)
      const effective = mergeEffectiveTrigger(baseTrigger, triggers[def.id])
      const subs = buildSubscriptionsFromTrigger(effective, def.baseSubs, debounceMs)
      effectiveByTarget.set(def.id, effective)
      engine.registerSubscriber({
        targetId: def.id,
        authorId: def.authorId,
        enabled: true,
        subscriptions: subs,
        interval: effective.interval,
        calendar: effective.calendar,
        execute: async ({ projectPath, trigger }) => {
          const pagesChanged = await def.run(projectPath, trigger)
          return { pagesChanged }
        },
      })
    }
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
      const baseTrigger = extractTriggerFromSubscriptions(baseSubs)
      const effective = mergeEffectiveTrigger(baseTrigger, cachedTriggers[targetId])
      const subs = buildSubscriptionsFromTrigger(effective, baseSubs, debounceMs)
      effectiveByTarget.set(targetId, effective)
      if (subs.length === 0 && !effective.calendar?.enabled && !effective.interval?.enabled) {
        engine.unregisterSubscriber(targetId)
        continue
      }
      const disabledSet = new Set(
        (item.disabledProjects ?? []).map((p) => normalizePath(p).toLowerCase()),
      )
      engine.registerSubscriber({
        targetId,
        authorId: targetId,
        enabled: item.enabled,
        isEnabledForProject: (pp) => !disabledSet.has(normalizePath(pp).toLowerCase()),
        subscriptions: subs,
        interval: effective.interval,
        calendar: effective.calendar,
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
    async getRuntimeStates(projectPath: string): Promise<Record<string, ActivityTriggerRuntimeState>> {
      if (options?.getRegistry) {
        const reg = await options.getRegistry()
        await reg.ensureLoaded()
        boundRegistryStore = reg.createAutomationStateStore()
        return reg.getAutomationRuntimeStatesForProject(projectPath)
      }
      const out: Record<string, ActivityTriggerRuntimeState> = {}
      for (const k of effectiveByTarget.keys()) {
        out[k] = engine.getRuntimeState(k, projectPath)
      }
      return out
    },
    async refreshFromRegistry() {
      if (!options?.getRegistry) return
      const reg = await options.getRegistry()
      await reg.ensureLoaded()
      boundRegistryStore = reg.createAutomationStateStore()
      const triggers = await reg.getAutomationTriggers()
      syncPlugins(reg.list(), triggers)
    },
    async notifyProjectOpened(projectPath: string) {
      const norm = normalizePath(projectPath)
      if (!norm) return
      await this.refreshFromRegistry()
      engine.trackProject(norm)
      const lower = norm.toLowerCase()
      if (!startupEmittedProjects.has(lower)) {
        startupEmittedProjects.add(lower)
        engine.emit({
          type: "app.startup",
          projectPath: norm,
          author: "system",
          triggerLabel: "startup",
          chainDepth: 0,
          at: nowFn(),
        })
      }
    },
    async setTrigger(targetId: string, rawConfig: ActivityTriggerConfig) {
      if (!options?.getRegistry) {
        throw new Error("Plugin registry is not available")
      }
      const config = normalizeActivityTriggerConfig(rawConfig)
      const proposedAfter = config.afterActivities ?? []
      if (proposedAfter.length > 0) {
        const edges = engine.afterEdgesByTarget()
        edges.delete(targetId)
        if (hasActivityCycle(targetId, proposedAfter, edges)) {
          throw new Error("That trigger would create a loop between activities.")
        }
      }
      const reg = await options.getRegistry()
      await reg.ensureLoaded()
      boundRegistryStore = reg.createAutomationStateStore()
      const updated = await reg.setAutomationTrigger(targetId, config)
      syncPlugins(cachedPlugins.length > 0 ? cachedPlugins : reg.list(), updated)
      return this.getEffectiveTriggers()
    },
    async flushState() {
      if (!options?.getRegistry) return
      const reg = await options.getRegistry().catch(() => null)
      await reg?.flushAutomationRuntimeStates()
    },
  }
}

const DOMAIN_EVENT_TYPES: readonly WikiDomainEventType[] = [
  "app.startup",
  "source.accepted",
  "ingest.completed",
  "pages.changed",
  "pages.searchable",
  "review.resolved",
  "timer.fired",
  "calendar.fired",
  "activity.completed",
]

/** Tells whether a text is one of the known wiki event types, so unknown events from callers are refused. */
function isDomainEventType(val: string): val is WikiDomainEventType {
  return DOMAIN_EVENT_TYPES.some((e) => e === val)
}

/** Registers the worker's "automation.*" calls, which the window uses to control the automatic activities. */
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

  peer.handle("automation.getRuntimeStates", async (params) => {
    const projectPath = stringParam(params, "projectPath")
    return automation.getRuntimeStates(projectPath)
  })

  peer.handle("automation.setTrigger", async (params) => {
    const p = isRecord(params) ? params : {}
    const targetId = stringParam(params, "targetId")
    const rawConfig = isRecord(p.config) ? p.config : p
    return automation.setTrigger(targetId, normalizeActivityTriggerConfig(rawConfig))
  })

  peer.handle("automation.emit", (params) => {
    const p = isRecord(params) ? params : {}
    const rawType = stringParam(params, "type")
    if (!isDomainEventType(rawType)) {
      throw new Error(`Unknown domain event "${rawType}"`)
    }
    const projectPath = stringParam(params, "projectPath")
    const paths = Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === "string") : undefined
    const count = typeof p.count === "number" && Number.isFinite(p.count) ? p.count : undefined
    const author = typeof p.author === "string" ? p.author : undefined
    const activity = typeof p.activity === "string" ? p.activity : undefined
    const visitedActivities = Array.isArray(p.visitedActivities)
      ? p.visitedActivities.filter((x): x is string => typeof x === "string")
      : undefined
    const event: WikiDomainEvent = {
      type: rawType,
      projectPath,
      paths,
      count,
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
