/**
 * Pre-ingest project/organization alias catalog derived from `purpose.md`
 * (and optional `projects` / `domains` sections). Enriches submitted source
 * records with matching `projects` and `tags` before ingest runs.
 */
import { fileExists, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"

export interface AliasCatalogEntry {
  project: string
  aliases: string[]
  domains: string[]
}

/**
 * Reads project names, their aliases and their web domains from the bullet lines of `purpose.md`.
 * Bullets that name the same project twice are merged into one entry.
 */
export function parseAliasCatalogFromPurpose(purposeText: string): AliasCatalogEntry[] {
  const entries: AliasCatalogEntry[] = []
  if (!purposeText.trim()) return entries

  const seenProjects = new Map<string, AliasCatalogEntry>()
  const addEntry = (project: string, aliases: string[], domains: string[]) => {
    const cleanName = project.trim()
    if (!cleanName) return
    const key = cleanName.toLowerCase()
    const existing = seenProjects.get(key)
    if (existing) {
      for (const a of aliases) {
        if (a && !existing.aliases.includes(a)) existing.aliases.push(a)
      }
      for (const d of domains) {
        if (d && !existing.domains.includes(d)) existing.domains.push(d)
      }
      return
    }
    const entry: AliasCatalogEntry = {
      project: cleanName,
      aliases: Array.from(new Set([cleanName, ...aliases.filter(Boolean)])),
      domains: Array.from(new Set(domains.filter(Boolean))),
    }
    seenProjects.set(key, entry)
    entries.push(entry)
  }

  // Match bullet lines like `- **Project Alpha** (aliases: Alpha, PA; domain: alpha.example.org)`
  // or `- Project Beta: beta-team, beta.example.com`
  for (const rawLine of purposeText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith("-") && !line.startsWith("*")) continue
    const body = line.slice(1).trim()
    const boldMatch = /^\*\*([^*]+)\*\*(.*)$/.exec(body)
    const colonMatch = !boldMatch ? /^([A-Z][A-Za-z0-9 _-]{1,40}):\s*(.+)$/.exec(body) : null
    if (!boldMatch && !colonMatch) continue

    const projectName = (boldMatch?.[1] ?? colonMatch?.[1] ?? "").trim()
    const rest = (boldMatch?.[2] ?? colonMatch?.[2] ?? "").trim()
    if (!projectName || projectName.length < 2) continue

    const domains = Array.from(rest.matchAll(/\b([a-z0-9.-]+\.[a-z]{2,})\b/gi)).map((m) =>
      m[1].toLowerCase(),
    )
    const aliasMatch = /aliases?\s*:\s*([^);\n]+)/i.exec(rest)
    const aliasTokens = aliasMatch
      ? aliasMatch[1]
          .split(/[,/]/)
          .map((s) => s.trim())
          .filter((s) => s.length >= 2)
      : []

    addEntry(projectName, aliasTokens, domains)
  }

  return entries
}

/** Loads the alias catalog from the project's `purpose.md`; returns an empty list when the file is missing or unreadable. */
export async function loadAliasCatalog(projectPath: string): Promise<AliasCatalogEntry[]> {
  const full = `${normalizePath(projectPath)}/purpose.md`
  if (!(await fileExists(full).catch(() => false))) return []
  try {
    return parseAliasCatalogFromPurpose(await readFile(full))
  } catch {
    return []
  }
}

/**
 * Returns the projects whose alias (three letters or longer) or domain appears in the text.
 * The match ignores upper and lower case.
 */
export function matchAliasCatalogForText(
  catalog: readonly AliasCatalogEntry[],
  text: string,
): string[] {
  if (catalog.length === 0 || !text) return []
  const lower = text.toLowerCase()
  const matched: string[] = []
  for (const entry of catalog) {
    const hitAlias = entry.aliases.some(
      (a) => a.length >= 3 && lower.includes(a.toLowerCase()),
    )
    const hitDomain = entry.domains.some((d) => lower.includes(`@${d}`) || lower.includes(d))
    if (hitAlias || hitDomain) {
      matched.push(entry.project)
    }
  }
  return matched
}
