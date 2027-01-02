/**
 * Suggestions that a plugin writes for one of its editable files, such as mail rules it proposes after it saw
 * the same kind of routine mail several times. A plugin declares such a file in its manifest with
 * `suggestsFor: { file, list }`. The suggestions file holds `{ "suggestions": [ ... ] }`; each suggestion is a
 * list entry for the target file plus a `fingerprint` and optional `evidence`.
 *
 * The Review page lists these suggestions. Accepting one appends the entry (without its bookkeeping fields) to
 * the target file's list and removes it from the suggestions; dismissing one only removes it. The plugin
 * leaves out suggestions that match an active entry, so a dismissed one can come back later when new mail
 * supports it again.
 */
import { isRecord } from "@/rpc/params"
import type { PluginManagedFileSuggestionTarget } from "@/lib/plugins/manifest"

/** One example that made the plugin suggest an entry. */
export interface SuggestionEvidence {
  title: string
  date?: string
  reason?: string
}

/** Another way to write the suggested entry, such as matching the subject instead of the whole sender. */
export interface SuggestionOption {
  label: string
  /** The fields that replace those of the suggested entry when this option is chosen. */
  fields: Record<string, unknown>
}

/** One suggestion, with the fields the target list would get and the plugin's evidence. */
export interface ManagedFileSuggestion {
  fingerprint: string
  /** The entry as it would be added to the target list. */
  entry: Record<string, unknown>
  evidence: SuggestionEvidence[]
  /** Ways to write the entry, narrowest first; empty when the plugin offers only `entry`. */
  options: SuggestionOption[]
}

/** Fields of a suggestion that are only for the review, not part of the accepted entry. */
const BOOKKEEPING_FIELDS = new Set(["fingerprint", "evidence", "threadIds", "options"])

/** Reads the suggestions from a suggestions file's data, skipping malformed entries. */
export function parseSuggestions(data: unknown): ManagedFileSuggestion[] {
  if (!isRecord(data) || !Array.isArray(data.suggestions)) return []
  const out: ManagedFileSuggestion[] = []
  for (const raw of data.suggestions) {
    if (!isRecord(raw) || typeof raw.fingerprint !== "string" || raw.fingerprint.trim() === "") continue
    const entry: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(raw)) {
      if (!BOOKKEEPING_FIELDS.has(key)) entry[key] = value
    }
    const evidence = Array.isArray(raw.evidence)
      ? raw.evidence.flatMap((e): SuggestionEvidence[] =>
          isRecord(e) && typeof e.title === "string"
            ? [{
                title: e.title,
                ...(typeof e.date === "string" ? { date: e.date } : {}),
                ...(typeof e.reason === "string" ? { reason: e.reason } : {}),
              }]
            : [],
        )
      : []
    const options = Array.isArray(raw.options)
      ? raw.options.flatMap((o): SuggestionOption[] => {
          if (!isRecord(o) || typeof o.label !== "string") return []
          const { label, ...fields } = o
          return Object.keys(fields).length > 0 ? [{ label, fields }] : []
        })
      : []
    out.push({ fingerprint: raw.fingerprint, entry, evidence, options })
  }
  return out
}

/** Returns the suggestions file's data without the suggestion that has this fingerprint. */
export function withoutSuggestion(data: unknown, fingerprint: string): Record<string, unknown> {
  const base = isRecord(data) ? data : {}
  const list = Array.isArray(base.suggestions) ? base.suggestions : []
  return {
    ...base,
    suggestions: list.filter((s) => !(isRecord(s) && s.fingerprint === fingerprint)),
  }
}

/**
 * Returns the target file's data with the entry added to its list. An equal entry that is already there is not
 * added twice.
 */
export function withAcceptedEntry(
  targetData: unknown,
  target: PluginManagedFileSuggestionTarget,
  entry: Record<string, unknown>,
): Record<string, unknown> {
  const base = isRecord(targetData) ? targetData : {}
  const current = base[target.list]
  const list: unknown[] = Array.isArray(current) ? current : []
  const key = JSON.stringify(entry)
  const present = list.some((item) => JSON.stringify(item) === key)
  return { ...base, [target.list]: present ? list : [...list, entry] }
}
