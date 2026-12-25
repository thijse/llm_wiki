/**
 * Changes the window sends to the background worker while it is down wait here and go out, in
 * order, once it is back. The worker stays the only writer; the window never writes them itself.
 */
export function createOutbox<T>(send: (item: T) => Promise<void>) {
  const waiting: T[] = []
  let flushing: Promise<void> | null = null

  async function flushNow(): Promise<void> {
    while (waiting.length > 0) {
      await send(waiting[0])
      waiting.shift()
    }
  }

  return {
    /** Sends now if nothing is waiting; otherwise (or when sending fails) keeps it for later. */
    async push(item: T): Promise<void> {
      waiting.push(item)
      if (waiting.length > 1) return
      try {
        await flushNow()
      } catch (err) {
        console.warn("[Worker] The background worker is not reachable; the change waits until it is back:", err)
      }
    },
    /** Sends what waits, for example when the worker is ready again. Stops at the first failure. */
    flush(): Promise<void> {
      flushing ??= flushNow().finally(() => {
        flushing = null
      })
      return flushing
    },
    size: (): number => waiting.length,
  }
}
