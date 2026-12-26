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

export interface WikiDomainEvent {
  type: WikiDomainEventType
  projectPath: string
  paths?: string[]
  author?: string
  runId?: string
  chainDepth?: number
  at?: number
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
  subscriberAuthor: string,
  event: WikiDomainEvent,
): boolean {
  if (!sub.events.includes(event.type)) return false
  const depth = event.chainDepth ?? 0
  if (depth >= MAX_CHAIN_DEPTH) return false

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
      const matching = held.events.filter((e) => matchesSubscription(spec, subscriber.authorId, e))
      if (matching.length === 0) continue
      const bKey = bucketKey(targetId, spec.id, normProject)
      const bucket = this.ensureBucket(bKey)
      for (const ev of matching) {
        bucket.events.push(ev)
        for (const p of ev.paths ?? []) bucket.paths.add(p)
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
          matchesSubscription(s, subscriber.authorId, event),
        )
        if (anySubMatches) {
          this.recordPausedEvents(subscriber.targetId, normProject, [event])
        }
        continue
      }

      for (const spec of subscriber.subscriptions) {
        if (!spec.enabledByDefault) continue
        if (!matchesSubscription(spec, subscriber.authorId, event)) continue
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
    bucket.maxChainDepth = Math.max(bucket.maxChainDepth, event.chainDepth ?? 0)

    if (bucket.timer) clearTimeout(bucket.timer)

    const now = Date.now()
    const earliestNext = bucket.lastRunAt > 0 ? bucket.lastRunAt + spec.minIntervalMs : 0
    const rateWait = Math.max(0, earliestNext - now)
    const waitMs = Math.max(spec.debounceMs, rateWait)

    bucket.timer = setTimeout(() => {
      bucket.timer = null
      this.flushBucket(subscriber, spec, projectPath, bucket, `event:${event.type}`).catch((err: unknown) => {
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
    const sig = pathSignature(batchPaths)
    const chainDepth = bucket.maxChainDepth
    bucket.events = []
    bucket.paths.clear()
    bucket.maxChainDepth = 0

    if (bucket.suppressedSignature !== null && sig === bucket.suppressedSignature) {
      bucket.suppressedSignature = null
      return
    }
    bucket.suppressedSignature = null

    let customInput: Record<string, unknown> = { paths: batchPaths }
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
        bucket.maxChainDepth = chainDepth
        if (bucket.timer) clearTimeout(bucket.timer)
        bucket.timer = setTimeout(() => {
          bucket.timer = null
          this.flushBucket(subscriber, spec, projectPath, bucket, trigger).catch(() => undefined)
        }, Math.max(50, decision.delayMs))
        return
      }
      if (decision.input) {
        customInput = { ...customInput, ...decision.input }
      }
    }

    bucket.runningSignature = sig
    bucket.lastRunAt = Date.now()
    try {
      const outcome = await subscriber.execute({
        subscription: spec,
        projectPath,
        trigger,
        paths: batchPaths,
        input: customInput,
        chainDepth,
      })
      if (!outcome.stopped && outcome.pagesChanged > 0) {
        this.emit({
          type: "pages.changed",
          projectPath,
          paths: outcome.changedPaths ?? batchPaths,
          author: subscriber.authorId,
          chainDepth: chainDepth + 1,
          at: Date.now(),
        })
      }
    } finally {
      bucket.runningSignature = null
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
          this.emit({
            type: "timer.fired",
            projectPath,
            chainDepth: 0,
            at: Date.now(),
          })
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
