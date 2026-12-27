/**
 * Event subscription, coalescing, timer, chain-limit, and pause/catch-up automation engine (section 12).
 *
 * Key rules:
 * - Events coalesce per (subscriber, subscription, project) over `debounceMs` and respect `minIntervalMs`.
 * - Self-authored changes and `ignoreAuthors` never re-trigger the author.
 * - Automatic chains stop at `MAX_CHAIN_DEPTH`.
 * - Unchanged runs (`pagesChanged === 0`) emit no downstream `pages.changed` event.
 * - While paused, matching events accumulate and fire a single catch-up run when resumed.
 * - Cancelling/stopping an active run clears any queued duplicate of the same input.
 */
import { normalizePath } from "@/lib/path-utils"
import type { PluginSubscriptionSpec, WikiDomainEventType } from "./manifest"

export const MAX_CHAIN_DEPTH = 3
export const MAX_ACTIVITY_CHAIN_STEPS = 8

export interface WikiDomainEvent {
  type: WikiDomainEventType
  projectPath: string
  paths?: string[]
  author?: string
  activity?: string
  runId?: string
  chainDepth?: number
  visitedActivities?: string[]
  at?: number
}

/**
 * Checks whether setting `targetId` to run after `afterActivities` introduces a direct or indirect loop.
 */
export function hasActivityCycle(
  targetId: string,
  afterActivities: readonly string[],
  existingAfterByTarget: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (afterActivities.includes(targetId)) return true
  // An edge `A` in `B.afterActivities` means: when `A` finishes, `B` runs (`A -> B`).
  // A cycle exists if `targetId` can reach any member of `afterActivities` along existing `X -> Y` edges,
  // equivalently if walking backwards from `afterActivities` via `afterActivities` reaches `targetId`.
  const stack = [...afterActivities]
  const seen = new Set<string>()
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (cur === targetId) return true
    if (seen.has(cur)) continue
    seen.add(cur)
    const upstream = existingAfterByTarget.get(cur) ?? []
    for (const next of upstream) {
      stack.push(next)
    }
  }
  return false
}

export type EvaluationDecision =
  | { action: "ignore" }
  | { action: "defer"; delayMs: number }
  | { action: "run"; input?: Record<string, unknown> }

export interface AutomationSubscriber {
  /** e.g. `"librarian:list-builder"` or `"plugin:semantic-linker"`. */
  targetId: string
  /** Author string written by this subscriber, e.g. `"librarian:list-builder"` or `"plugin:semantic-linker"`. */
  authorId: string
  enabled: boolean
  subscriptions: PluginSubscriptionSpec[]
  evaluate?: (context: {
    subscription: PluginSubscriptionSpec
    projectPath: string
    events: WikiDomainEvent[]
    paths: string[]
  }) => Promise<EvaluationDecision>
  execute: (context: {
    subscription: PluginSubscriptionSpec
    projectPath: string
    trigger: string
    paths: string[]
    input: Record<string, unknown>
    chainDepth: number
  }) => Promise<{ pagesChanged: number; changedPaths?: string[]; stopped?: boolean }>
}

interface BucketState {
  events: WikiDomainEvent[]
  paths: Set<string>
  visitedActivities: Set<string>
  maxChainDepth: number
  timer: ReturnType<typeof setTimeout> | null
  lastRunAt: number
  runningSignature: string | null
  suppressedSignature: string | null
}

function bucketKey(targetId: string, subId: string, projectPath: string): string {
  return `${targetId}\0${subId}\0${normalizePath(projectPath).toLowerCase()}`
}

function pauseKey(targetId: string, projectPath: string): string {
  return `${targetId}\0${normalizePath(projectPath).toLowerCase()}`
}

function pathSignature(paths: readonly string[]): string {
  return [...paths].sort().join("\n")
}

function matchesSubscription(
  sub: PluginSubscriptionSpec,
  subscriberTargetId: string,
  subscriberAuthor: string,
  event: WikiDomainEvent,
): boolean {
  if (!sub.events.includes(event.type)) return false
  const depth = event.chainDepth ?? 0

  if (event.type === "activity.completed") {
    if (!event.activity || event.activity === subscriberTargetId) return false
    const allowed = sub.afterActivities ?? []
    if (!allowed.includes(event.activity) && !allowed.includes("*")) return false
    if ((event.visitedActivities ?? []).includes(subscriberTargetId)) return false
    if (depth >= MAX_ACTIVITY_CHAIN_STEPS) return false
  } else {
    if (depth >= MAX_CHAIN_DEPTH) return false
  }

  if (event.author) {
    if (event.author === subscriberAuthor) return false
    if (sub.ignoreAuthors.includes(event.author)) return false
  }

  if (sub.pathPrefixes.length > 0 && event.paths && event.paths.length > 0) {
    const anyMatches = event.paths.some((p) => {
      const norm = p.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase()
      return sub.pathPrefixes.some((prefix) =>
        norm.startsWith(prefix.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase()),
      )
    })
    if (!anyMatches) return false
  }
  return true
}

export class AutomationEngine {
  private readonly subscribers = new Map<string, AutomationSubscriber>()
  private readonly buckets = new Map<string, BucketState>()
  private readonly paused = new Set<string>()
  private readonly pausedEvents = new Map<string, { projectPath: string; events: WikiDomainEvent[]; paths: Set<string> }>()
  private readonly intervalTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly activeProjects = new Set<string>()
  private readonly activeAutomationRuns = new Map<string, number>()

  registerSubscriber(sub: AutomationSubscriber): void {
    this.clearTimersFor(sub.targetId)
    this.subscribers.set(sub.targetId, sub)
    if (sub.enabled) {
      this.startTimersFor(sub)
    }
  }

  unregisterSubscriber(targetId: string): void {
    this.clearTimersFor(targetId)
    this.subscribers.delete(targetId)
  }

  trackProject(projectPath: string): void {
    const norm = normalizePath(projectPath)
    if (norm) this.activeProjects.add(norm)
  }

  isRunningViaAutomation(targetId: string, projectPath: string): boolean {
    return (this.activeAutomationRuns.get(pauseKey(targetId, projectPath)) ?? 0) > 0
  }

  afterEdgesByTarget(): Map<string, string[]> {
    const out = new Map<string, string[]>()
    for (const sub of this.subscribers.values()) {
      if (!sub.enabled) continue
      const list = new Set<string>()
      for (const spec of sub.subscriptions) {
        if (!spec.enabledByDefault) continue
        for (const upstream of spec.afterActivities ?? []) {
          if (upstream && upstream !== "*") list.add(upstream)
        }
      }
      if (list.size > 0) out.set(sub.targetId, Array.from(list))
    }
    return out
  }

  isPaused(targetId: string, projectPath: string): boolean {
    return this.paused.has(pauseKey(targetId, projectPath))
  }

  pause(targetId: string, projectPath: string): void {
    const normProject = normalizePath(projectPath)
    this.paused.add(pauseKey(targetId, normProject))
    // Cancel pending debounce timers for this target + project and fold their events into pausedEvents.
    const subscriber = this.subscribers.get(targetId)
    if (!subscriber) return
    for (const spec of subscriber.subscriptions) {
      const bKey = bucketKey(targetId, spec.id, normProject)
      const bucket = this.buckets.get(bKey)
      if (bucket?.timer) {
        clearTimeout(bucket.timer)
        bucket.timer = null
      }
      if (bucket && bucket.events.length > 0) {
        this.recordPausedEvents(targetId, normProject, bucket.events)
        bucket.events = []
        bucket.paths.clear()
        bucket.visitedActivities.clear()
      }
    }
  }

  async resume(targetId: string, projectPath: string): Promise<void> {
    const normProject = normalizePath(projectPath)
    const pKey = pauseKey(targetId, normProject)
    this.paused.delete(pKey)
    const held = this.pausedEvents.get(pKey)
    this.pausedEvents.delete(pKey)
    if (!held || held.events.length === 0) return

    const subscriber = this.subscribers.get(targetId)
    if (!subscriber?.enabled) return

    // Catch up ONCE per matching subscription with all coalesced events!
    for (const spec of subscriber.subscriptions) {
      const matching = held.events.filter((e) =>
        matchesSubscription(spec, subscriber.targetId, subscriber.authorId, e),
      )
      if (matching.length === 0) continue
      const bKey = bucketKey(targetId, spec.id, normProject)
      const bucket = this.ensureBucket(bKey)
      for (const ev of matching) {
        bucket.events.push(ev)
        for (const p of ev.paths ?? []) bucket.paths.add(p)
        if (ev.activity) bucket.visitedActivities.add(ev.activity)
        for (const v of ev.visitedActivities ?? []) bucket.visitedActivities.add(v)
      }
      await this.flushBucket(subscriber, spec, normProject, bucket, "catch-up")
    }
  }

  /** Marks the currently running input as cancelled so queued duplicates don't immediately restart it. */
  notifyStopped(targetId: string, projectPath: string): void {
    const normProject = normalizePath(projectPath)
    const subscriber = this.subscribers.get(targetId)
    if (!subscriber) return
    for (const spec of subscriber.subscriptions) {
      const bucket = this.buckets.get(bucketKey(targetId, spec.id, normProject))
      if (!bucket) continue
      if (bucket.timer) {
        clearTimeout(bucket.timer)
        bucket.timer = null
      }
      if (bucket.runningSignature !== null) {
        bucket.suppressedSignature = bucket.runningSignature
      }
      bucket.events = []
      bucket.paths.clear()
      bucket.visitedActivities.clear()
    }
  }

  emit(event: WikiDomainEvent): void {
    const normProject = normalizePath(event.projectPath)
    if (!normProject) return
    this.activeProjects.add(normProject)

    for (const subscriber of this.subscribers.values()) {
      if (!subscriber.enabled) continue

      if (this.isPaused(subscriber.targetId, normProject)) {
        const anySubMatches = subscriber.subscriptions.some((s) =>
          matchesSubscription(s, subscriber.targetId, subscriber.authorId, event),
        )
        if (anySubMatches) {
          this.recordPausedEvents(subscriber.targetId, normProject, [event])
        }
        continue
      }

      for (const spec of subscriber.subscriptions) {
        if (!spec.enabledByDefault) continue
        if (!matchesSubscription(spec, subscriber.targetId, subscriber.authorId, event)) continue
        this.enqueueForSubscription(subscriber, spec, normProject, event)
      }
    }
  }

  dispose(): void {
    for (const timer of this.intervalTimers.values()) clearInterval(timer)
    this.intervalTimers.clear()
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer)
    }
    this.buckets.clear()
  }

  private recordPausedEvents(
    targetId: string,
    projectPath: string,
    events: readonly WikiDomainEvent[],
  ): void {
    const pKey = pauseKey(targetId, projectPath)
    const existing = this.pausedEvents.get(pKey) ?? {
      projectPath,
      events: [],
      paths: new Set<string>(),
    }
    for (const ev of events) {
      existing.events.push(ev)
      for (const p of ev.paths ?? []) existing.paths.add(p)
    }
    this.pausedEvents.set(pKey, existing)
  }

  private ensureBucket(bKey: string): BucketState {
    let bucket = this.buckets.get(bKey)
    if (!bucket) {
      bucket = {
        events: [],
        paths: new Set<string>(),
        visitedActivities: new Set<string>(),
        maxChainDepth: 0,
        timer: null,
        lastRunAt: 0,
        runningSignature: null,
        suppressedSignature: null,
      }
      this.buckets.set(bKey, bucket)
    }
    return bucket
  }

  private enqueueForSubscription(
    subscriber: AutomationSubscriber,
    spec: PluginSubscriptionSpec,
    projectPath: string,
    event: WikiDomainEvent,
  ): void {
    const bKey = bucketKey(subscriber.targetId, spec.id, projectPath)
    const bucket = this.ensureBucket(bKey)
    bucket.events.push(event)
    for (const p of event.paths ?? []) bucket.paths.add(p)
    if (event.activity) bucket.visitedActivities.add(event.activity)
    for (const v of event.visitedActivities ?? []) bucket.visitedActivities.add(v)
    bucket.maxChainDepth = Math.max(bucket.maxChainDepth, event.chainDepth ?? 0)

    if (bucket.timer) clearTimeout(bucket.timer)

    const now = Date.now()
    const earliestNext = bucket.lastRunAt > 0 ? bucket.lastRunAt + spec.minIntervalMs : 0
    const rateWait = Math.max(0, earliestNext - now)
    const waitMs = Math.max(spec.debounceMs, rateWait)

    const triggerLabel = event.type === "activity.completed" && event.activity
      ? `after:${event.activity}`
      : `event:${event.type}`

    bucket.timer = setTimeout(() => {
      bucket.timer = null
      this.flushBucket(subscriber, spec, projectPath, bucket, triggerLabel).catch((err: unknown) => {
        console.warn(`[automation] failed run for ${subscriber.targetId}:`, err)
      })
    }, waitMs)
  }

  private async flushBucket(
    subscriber: AutomationSubscriber,
    spec: PluginSubscriptionSpec,
    projectPath: string,
    bucket: BucketState,
    trigger: string,
  ): Promise<void> {
    if (!subscriber.enabled || this.isPaused(subscriber.targetId, projectPath)) return
    if (bucket.events.length === 0) return

    const batchEvents = [...bucket.events]
    const batchPaths = Array.from(bucket.paths).sort()
    const visited = Array.from(bucket.visitedActivities)
    const completedParents = Array.from(
      new Set(
        batchEvents
          .filter((e) => e.type === "activity.completed" && Boolean(e.activity))
          .map((e) => e.activity as string),
      ),
    )
    const effectiveTrigger = completedParents.length > 0 && trigger.startsWith("after:")
      ? `after:${completedParents.join(",")}`
      : trigger
    const sig = completedParents.length > 0
      ? `after:${completedParents.sort().join(",")}\0${pathSignature(batchPaths)}`
      : pathSignature(batchPaths)
    const chainDepth = bucket.maxChainDepth
    bucket.events = []
    bucket.paths.clear()
    bucket.visitedActivities.clear()
    bucket.maxChainDepth = 0

    if (bucket.suppressedSignature !== null && sig === bucket.suppressedSignature) {
      bucket.suppressedSignature = null
      return
    }
    bucket.suppressedSignature = null

    let customInput: Record<string, unknown> = { paths: batchPaths }
    if (completedParents.length > 0) {
      customInput.afterActivities = completedParents
    }
    if (spec.useDecisionStep && subscriber.evaluate) {
      const decision = await subscriber.evaluate({
        subscription: spec,
        projectPath,
        events: batchEvents,
        paths: batchPaths,
      })
      if (decision.action === "ignore") {
        return
      }
      if (decision.action === "defer") {
        for (const ev of batchEvents) bucket.events.push(ev)
        for (const p of batchPaths) bucket.paths.add(p)
        for (const v of visited) bucket.visitedActivities.add(v)
        bucket.maxChainDepth = chainDepth
        if (bucket.timer) clearTimeout(bucket.timer)
        bucket.timer = setTimeout(() => {
          bucket.timer = null
          this.flushBucket(subscriber, spec, projectPath, bucket, effectiveTrigger).catch(() => undefined)
        }, Math.max(50, decision.delayMs))
        return
      }
      if (decision.input) {
        customInput = { ...customInput, ...decision.input }
      }
    }

    const activeKey = pauseKey(subscriber.targetId, projectPath)
    this.activeAutomationRuns.set(activeKey, (this.activeAutomationRuns.get(activeKey) ?? 0) + 1)
    bucket.runningSignature = sig
    bucket.lastRunAt = Date.now()
    try {
      const outcome = await subscriber.execute({
        subscription: spec,
        projectPath,
        trigger: effectiveTrigger,
        paths: batchPaths,
        input: customInput,
        chainDepth,
      })
      if (!outcome.stopped) {
        this.emit({
          type: "activity.completed",
          projectPath,
          activity: subscriber.targetId,
          author: subscriber.authorId,
          paths: outcome.changedPaths ?? batchPaths,
          chainDepth: chainDepth + 1,
          visitedActivities: Array.from(new Set([...visited, subscriber.targetId])),
          at: Date.now(),
        })
        if (outcome.pagesChanged > 0) {
          this.emit({
            type: "pages.changed",
            projectPath,
            paths: outcome.changedPaths ?? batchPaths,
            author: subscriber.authorId,
            chainDepth: chainDepth + 1,
            at: Date.now(),
          })
        }
      }
    } finally {
      bucket.runningSignature = null
      const rem = (this.activeAutomationRuns.get(activeKey) ?? 1) - 1
      if (rem <= 0) this.activeAutomationRuns.delete(activeKey)
      else this.activeAutomationRuns.set(activeKey, rem)
    }
  }

  private startTimersFor(subscriber: AutomationSubscriber): void {
    for (const spec of subscriber.subscriptions) {
      if (!spec.enabledByDefault || !spec.events.includes("timer.fired") || !spec.everySeconds) {
        continue
      }
      const intervalMs = Math.max(5, spec.everySeconds) * 1_000
      const tKey = `${subscriber.targetId}\0${spec.id}`
      const handle = setInterval(() => {
        for (const projectPath of this.activeProjects) {
          const timerEvent: WikiDomainEvent = {
            type: "timer.fired",
            projectPath,
            chainDepth: 0,
            at: Date.now(),
          }
          if (this.isPaused(subscriber.targetId, projectPath)) {
            this.recordPausedEvents(subscriber.targetId, projectPath, [timerEvent])
          } else {
            this.enqueueForSubscription(subscriber, spec, projectPath, timerEvent)
          }
        }
      }, intervalMs)
      handle.unref?.()
      this.intervalTimers.set(tKey, handle)
    }
  }

  private clearTimersFor(targetId: string): void {
    for (const [key, handle] of this.intervalTimers.entries()) {
      if (key.startsWith(`${targetId}\0`)) {
        clearInterval(handle)
        this.intervalTimers.delete(key)
      }
    }
  }
}
