/**
 * The smallest and largest number of parallel jobs a user may set in the
 * settings, and a helper that keeps a chosen number inside that range.
 */
export const MIN_USER_CONCURRENCY = 1
export const MAX_USER_CONCURRENCY = 64

/** Rounds the value down and keeps it between 1 and 64; uses the fallback when the value is not a finite number. */
export function clampUserConcurrency(value: number, fallback = MIN_USER_CONCURRENCY): number {
  const resolved = Number.isFinite(value) ? Math.floor(value) : Math.floor(fallback)
  return Math.max(
    MIN_USER_CONCURRENCY,
    Math.min(MAX_USER_CONCURRENCY, resolved),
  )
}
