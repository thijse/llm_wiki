/**
 * Natural text sorting, where numbers inside names are compared by value, so
 * "page 2" comes before "page 10". Upper and lower case are treated alike.
 */
const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
})

/** Compares in natural order; when the collator sees two strings as equal, it falls back to plain code order so the result is stable. */
export function naturalCompare(a: string, b: string): number {
  const natural = NATURAL_COLLATOR.compare(a, b)
  if (natural !== 0) return natural
  if (a === b) return 0
  return a < b ? -1 : 1
}
