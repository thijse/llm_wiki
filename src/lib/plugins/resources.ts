/**
 * Shared resource lock manager and repeat-safe idempotency tracker for plugin and librarian runs.
 * Two runs that declare the same resource never execute at the same time; the second waits and
 * reports which run holds the resource.
 */

export interface HeldResource {
  runId: string
  holderLabel: string
}

interface Waiter {
  runId: string
  holderLabel: string
  resources: string[]
  onAcquired: (release: () => void) => void
  onCancelled: (reason: Error) => void
  onWaiting?: (resource: string, heldBy: HeldResource) => void
}

export class ResourceCoordinator {
  private readonly held = new Map<string, HeldResource>()
  private readonly waiters: Waiter[] = []
  private readonly activeKeys = new Map<string, Promise<unknown>>()

  /** Deduplicates a repeat-safe start request while a run with the same key is active. */
  runOnceByKey<T>(idempotencyKey: string | undefined, start: () => Promise<T>): Promise<T> {
    if (!idempotencyKey) return start()
    const existing = this.activeKeys.get(idempotencyKey)
    if (existing) {
      return existing as Promise<T>
    }
    const promise = start().finally(() => {
      if (this.activeKeys.get(idempotencyKey) === promise) {
        this.activeKeys.delete(idempotencyKey)
      }
    })
    this.activeKeys.set(idempotencyKey, promise)
    return promise
  }

  acquire(options: {
    runId: string
    holderLabel: string
    resources: readonly string[]
    signal?: AbortSignal
    onWaiting?: (resource: string, heldBy: HeldResource) => void
  }): Promise<() => void> {
    const normalized = Array.from(
      new Set(options.resources.map((r) => r.trim()).filter(Boolean)),
    ).sort()

    if (normalized.length === 0) {
      return Promise.resolve(() => {})
    }

    if (options.signal?.aborted) {
      return Promise.reject(new DOMException("Stopped while waiting for resources", "AbortError"))
    }

    const blocker = this.findBlocker(normalized)
    if (!blocker) {
      this.claim(options.runId, options.holderLabel, normalized)
      return Promise.resolve(() => this.release(options.runId, normalized))
    }

    options.onWaiting?.(blocker.resource, blocker.holder)

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        runId: options.runId,
        holderLabel: options.holderLabel,
        resources: normalized,
        onAcquired: resolve,
        onCancelled: reject,
        onWaiting: options.onWaiting,
      }
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
        reject(new DOMException("Stopped while waiting for resources", "AbortError"))
      }
      options.signal?.addEventListener("abort", onAbort, { once: true })
      waiter.onAcquired = (rel) => {
        options.signal?.removeEventListener("abort", onAbort)
        resolve(rel)
      }
      this.waiters.push(waiter)
    })
  }

  private findBlocker(resources: readonly string[]): { resource: string; holder: HeldResource } | null {
    for (const res of resources) {
      const holder = this.held.get(res)
      if (holder) return { resource: res, holder }
    }
    return null
  }

  private claim(runId: string, holderLabel: string, resources: readonly string[]): void {
    for (const res of resources) {
      this.held.set(res, { runId, holderLabel })
    }
  }

  private release(runId: string, resources: readonly string[]): void {
    for (const res of resources) {
      if (this.held.get(res)?.runId === runId) {
        this.held.delete(res)
      }
    }
    this.wakeWaiters()
  }

  private wakeWaiters(): void {
    let i = 0
    while (i < this.waiters.length) {
      const w = this.waiters[i]
      const blocker = this.findBlocker(w.resources)
      if (!blocker) {
        this.waiters.splice(i, 1)
        this.claim(w.runId, w.holderLabel, w.resources)
        w.onAcquired(() => this.release(w.runId, w.resources))
      } else {
        w.onWaiting?.(blocker.resource, blocker.holder)
        i += 1
      }
    }
  }
}
