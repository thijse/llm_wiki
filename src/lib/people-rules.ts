/**
 * Shared pieces of the people name resolver, the librarian that links names in pages to the person pages
 * in `wiki/people/`. This file holds its settings and its rule book (which name means which person, and
 * which words are not people), both stored as commented JSON in `.llm-wiki/`.
 *
 * It also has name helpers: nicknames, "Lastname, Firstname" order, surname particles such as "van der",
 * and building a person page's file name. Finally it adds links to a page and creates person pages.
 */
import { createDirectory, fileExists, readFile, writeFile, writeFileAtomic } from "@/commands/fs"
import { withWriteAuthor, type WriteAuthor } from "@/commands/write-context"
import {
  ensureCommentHeaderOnRawJson,
  parseCommentedJson,
  stringifyCommentedJson,
} from "@/lib/commented-json"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizePath } from "@/lib/path-utils"
import { isRecord } from "@/rpc/params"

export const PEOPLE_RULES_FILE_HEADER: readonly string[] = [
  "People Name and Directory Rules (.llm-wiki/people-rules.json)",
  "Stores nickname links, context-specific name matches, and words that are not people.",
  "Comments (// or /* ... */) and trailing commas are allowed and kept when rules are updated.",
  "",
  "Each object in \"rules\" uses:",
  "  \"kind\": \"alias\" (always link mention to targetSlug), \"contextual\" (link when topics or collaborators match), or \"ignore\" (never treat mention as a person).",
  "  \"mention\": Name or word as written in notes, chats, or emails (for example \"Bob\" or \"Sprint\").",
  "  \"targetSlug\": Person file name without .md in wiki/people/ (for example \"robert-martin\").",
  "  \"targetRelNoExt\": Relative wiki path without .md (for example \"people/robert-martin\").",
  "  \"scopePage\": Optional single wiki page path when a rule applies only on one page.",
  "  \"source\": \"user\" (your manual edits always override automatic rules), \"ai\", or \"deterministic\".",
]

export const PEOPLE_CONFIG_FILE_HEADER: readonly string[] = [
  "People Name Resolver Settings (.llm-wiki/people-resolver-config.json)",
  "Controls when missing wiki/people pages are created and lists project words that are not people.",
  "Comments (// or /* ... */) and trailing commas are allowed and kept when settings are saved.",
  "",
  "Fields:",
  "  \"autoCreateMode\": \"grounded\" (default: auto-create when backed by email or source frontmatter), \"all-recurring\", or \"propose-only\".",
  "  \"minMentionsForNewPerson\": Minimum pages or sources mentioning a name before proposing or creating a page (1 to 20, default: 2).",
  "  \"aiConfidenceThreshold\": Minimum AI confidence score (50 to 99, default: 75) to link an ambiguous short name automatically.",
  "  \"extraStopWords\": Lowercase project words, team names, or acronyms that should never be treated as people (default: []).",
]

export const PEOPLE_ALIAS_START = "<!-- people-name-resolver:aliases:start -->"
export const PEOPLE_ALIAS_END = "<!-- people-name-resolver:aliases:end -->"

export type AutoCreatePeopleMode = "grounded" | "all-recurring" | "propose-only"

export interface PeopleResolverConfig {
  /**
   * When to generate a missing `wiki/people/<slug>.md` base file automatically:
   * - `"grounded"`: auto-create when a recurring person is backed by an email header or source `people:` frontmatter; propose prose-only names for review.
   * - `"all-recurring"`: auto-create for all recurring person names (2+ pages/sources with person context).
   * - `"propose-only"`: never auto-create; always propose in the People review tab.
   */
  autoCreateMode: AutoCreatePeopleMode
  /** Minimum AI confidence (0-100) required to link an ambiguous mention automatically. */
  aiConfidenceThreshold: number
  /** Minimum distinct pages or sources before proposing or creating a new person base page. */
  minMentionsForNewPerson: number
  /** Optional project-specific lowercase words stored locally in `.llm-wiki/people-resolver-config.json` that should never be treated as person names. */
  extraStopWords: string[]
}

export const DEFAULT_PEOPLE_RESOLVER_CONFIG: PeopleResolverConfig = {
  autoCreateMode: "grounded",
  aiConfidenceThreshold: 75,
  minMentionsForNewPerson: 2,
  extraStopWords: [],
}

/** Fills in missing settings and keeps numbers in their allowed ranges; unknown values fall back to the defaults. */
export function normalizePeopleResolverConfig(raw: unknown): PeopleResolverConfig {
  if (!isRecord(raw)) return { ...DEFAULT_PEOPLE_RESOLVER_CONFIG, extraStopWords: [] }
  const modeRaw = raw.autoCreateMode
  const autoCreateMode: AutoCreatePeopleMode =
    modeRaw === "all-recurring" || modeRaw === "propose-only" || modeRaw === "grounded"
      ? modeRaw
      : DEFAULT_PEOPLE_RESOLVER_CONFIG.autoCreateMode
  const aiConfidenceThreshold =
    typeof raw.aiConfidenceThreshold === "number" && Number.isFinite(raw.aiConfidenceThreshold)
      ? Math.max(50, Math.min(99, Math.round(raw.aiConfidenceThreshold)))
      : DEFAULT_PEOPLE_RESOLVER_CONFIG.aiConfidenceThreshold
  const minMentionsForNewPerson =
    typeof raw.minMentionsForNewPerson === "number" && Number.isFinite(raw.minMentionsForNewPerson)
      ? Math.max(1, Math.min(20, Math.floor(raw.minMentionsForNewPerson)))
      : DEFAULT_PEOPLE_RESOLVER_CONFIG.minMentionsForNewPerson
  const extraStopWords = Array.isArray(raw.extraStopWords)
    ? Array.from(
        new Set(
          raw.extraStopWords
            .filter((x): x is string => typeof x === "string")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean),
        ),
      ).sort()
    : []
  return {
    autoCreateMode,
    aiConfidenceThreshold,
    minMentionsForNewPerson,
    extraStopWords,
  }
}

export interface PersonMappingRule {
  id: string
  kind: "alias" | "contextual" | "ignore"
  /** Written form matched in text (case-insensitive for aliases, exact case for single-token names). */
  mention: string
  targetSlug?: string
  targetRelNoExt?: string
  /** Optional wiki relative path when this decision applies only to a single page. */
  scopePage?: string
  /** Optional topic keywords or concept slugs when induced from domain expertise context. */
  requiredTopics?: string[]
  /** Optional co-occurring person slugs when induced from collaboration context. */
  requiredCollaborators?: string[]
  source: "deterministic" | "ai" | "user"
  confidence?: number
  reason?: string
  updatedAt: number
}

export interface PeopleRulebookFile {
  version: 1
  rules: PersonMappingRule[]
}

export interface PersonSnapshotSummary {
  slug: string
  relPath: string
  relNoExt: string
  title: string
  emails: string[]
  aliases: string[]
  expertiseTopics: string[]
  collaborators: string[]
  shortBio: string
}

export interface PeopleResolverSnapshot {
  config: PeopleResolverConfig
  people: PersonSnapshotSummary[]
  rules: PersonMappingRule[]
}

const SURNAME_PARTICLES = new Set([
  "van", "de", "den", "der", "het", "'t", "ten", "ter", "te",
  "von", "zu", "zum", "zur", "vom",
  "da", "do", "dos", "das", "del", "della", "degli", "di", "du", "des", "la", "le",
  "el", "al", "bin", "ibn", "st", "st.",
])

const NICKNAME_GROUPS: readonly (readonly string[])[] = [
  ["alexander", "alexandra", "alex", "sander", "sascha", "xander", "lex"],
  ["robert", "rob", "bob", "bobby", "robby", "bert"],
  ["william", "will", "bill", "billy", "liam", "wim", "willem"],
  ["michael", "mike", "mick", "michiel", "michel"],
  ["christopher", "christina", "christine", "chris", "kris"],
  ["johannes", "johan", "jan", "john", "johnny", "jon", "hans"],
  ["cornelis", "cornelius", "kees", "cor"],
  ["sebastiaan", "sebastian", "bas", "seb"],
  ["nikolaas", "nicholas", "nicolas", "nick", "nico", "klaas", "niko"],
  ["matthew", "matthijs", "mathias", "matt", "thijs"],
  ["daniel", "dan", "danny", "daan"],
  ["thomas", "tom", "tommy", "thom"],
  ["david", "dave", "davy"],
  ["richard", "rick", "dick", "rik"],
  ["edward", "eduard", "ed", "eddie", "ted"],
  ["james", "jim", "jimmy", "jamie"],
  ["joseph", "jozef", "joe", "joey", "jos"],
  ["benjamin", "ben", "benny"],
  ["samuel", "samantha", "sam", "sammy"],
  ["andrew", "andreas", "andre", "andy", "drew"],
  ["peter", "pieter", "pete", "piet"],
  ["stephen", "steven", "stefan", "steve", "stef"],
  ["patrick", "patricia", "pat"],
  ["anthony", "antonius", "anton", "tony", "toon"],
  ["elizabeth", "elisabeth", "liz", "beth", "eliza", "liesbeth", "lisa"],
  ["katherine", "catherine", "kathryn", "catharina", "kate", "katie", "katja", "katrin"],
  ["margaret", "margaretha", "margriet", "maggie", "meg"],
  ["jennifer", "jen", "jenny"],
  ["rebecca", "becky"],
  ["victoria", "viktor", "victor", "vicky", "vic"],
  ["suzanne", "susanna", "susan", "sue", "sanne"],
  ["johanna", "anna", "anne", "ann", "anneke", "annie"],
  ["franciscus", "francis", "frank", "frans"],
  ["hendrik", "henry", "henk", "hank", "harry"],
  ["martijn", "martin", "martinus", "marty"],
  ["laurens", "lawrence", "laurent", "larry"],
  ["maximilian", "maxime", "max"],
  ["frederik", "frederick", "fred", "freddy", "freek"],
  ["theodorus", "theodore", "theo"],
  ["gabriel", "gabrielle", "gabe", "gaby"],
  ["nathaniel", "nathan", "nate"],
  ["zachary", "zach", "zack"],
  ["gregory", "greg"],
  ["timothy", "tim"],
  ["jonathan", "jon"],
  ["leonard", "leonardus", "leo", "lennard"],
]

const NICKNAME_MAP = (() => {
  const map = new Map<string, Set<string>>()
  for (const group of NICKNAME_GROUPS) {
    for (const name of group) {
      const existing = map.get(name) ?? new Set<string>()
      for (const peer of group) {
        if (peer !== name) existing.add(peer)
      }
      map.set(name, existing)
    }
  }
  return map
})()

/** Other forms of a first name from the built-in nickname list, such as "Bob" for "Robert". */
export function expandNicknames(firstName: string): string[] {
  const key = firstName.trim().toLowerCase()
  const peers = NICKNAME_MAP.get(key)
  return peers ? Array.from(peers) : []
}

/** True when two first names are the same, ignoring case, or nicknames of each other. */
export function areNicknamesEquivalent(a: string, b: string): boolean {
  const la = a.trim().toLowerCase()
  const lb = b.trim().toLowerCase()
  if (!la || !lb) return false
  if (la === lb) return true
  return NICKNAME_MAP.get(la)?.has(lb) === true
}

/** Capitalizes one word of a name, but keeps surname particles such as "van" or "de" in lower case. */
export function capitalizeNameToken(word: string): string {
  if (!word) return ""
  if (SURNAME_PARTICLES.has(word.toLowerCase())) return word.toLowerCase()
  return word[0].toUpperCase() + word.slice(1)
}

/** Cleans up a name: removes text in brackets and titles such as "Dr.", and turns "Lastname, Firstname" around. */
export function normalizePersonDisplayName(raw: string): string {
  let cleaned = raw
    .trim()
    .replace(/\([^)]*\)/g, " ")
    .replace(/^(?:dr\.?|prof\.?|ir\.?|ing\.?|mr\.?|mrs\.?|ms\.?)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!cleaned) return ""

  // Convert "Lastname, Firstname" -> "Firstname Lastname"
  const commaIdx = cleaned.indexOf(",")
  if (commaIdx > 0) {
    const last = cleaned.slice(0, commaIdx).trim()
    const first = cleaned.slice(commaIdx + 1).trim()
    if (first && last && !first.includes(",")) {
      cleaned = `${first} ${last}`.replace(/\s+/g, " ").trim()
    }
  }
  return cleaned
}

/** The file name for a person page: lower-case letters and digits with dashes, accents removed, at most 60 characters. */
export function personSlugFromTitle(title: string): string {
  const normalized = normalizePersonDisplayName(title)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return normalized.slice(0, 60).replace(/-+$/g, "") || "person"
}

export interface ParsedPersonName {
  firstName: string
  middleParts: string[]
  lastName: string
  coreSurname: string
  initials: string[]
  alternateFullForms: string[]
}

/**
 * Splits a full name into first name, middle parts and last name, keeping particles such as "van der"
 * with the last name, and lists other ways the name may be written, such as "J. Berg".
 */
export function parsePersonNameParts(fullTitle: string): ParsedPersonName {
  const clean = normalizePersonDisplayName(fullTitle)
  const rawTokens = clean.split(/\s+/).filter(Boolean)
  if (rawTokens.length === 0) {
    return {
      firstName: "",
      middleParts: [],
      lastName: "",
      coreSurname: "",
      initials: [],
      alternateFullForms: [],
    }
  }
  const firstName = rawTokens[0][0].toUpperCase() + rawTokens[0].slice(1)
  if (rawTokens.length === 1) {
    return {
      firstName,
      middleParts: [],
      lastName: "",
      coreSurname: "",
      initials: [],
      alternateFullForms: [],
    }
  }

  // Detect surname particles (e.g. "Jan van der Berg" -> lastName "van der Berg", coreSurname "Berg").
  let particleStart = rawTokens.length - 1
  while (
    particleStart > 1 &&
    SURNAME_PARTICLES.has(rawTokens[particleStart - 1].toLowerCase())
  ) {
    particleStart -= 1
  }

  // If no particles, check 3+ token names like "Carlos Alvarez Morales".
  const coreSurname = rawTokens[rawTokens.length - 1][0].toUpperCase() + rawTokens[rawTokens.length - 1].slice(1)
  const lastTokens = rawTokens.slice(particleStart).map((t, idx, arr) =>
    idx === arr.length - 1 ? t[0].toUpperCase() + t.slice(1) : capitalizeNameToken(t),
  )
  const lastName = lastTokens.join(" ")
  const middleParts = rawTokens.slice(1, particleStart)

  const initials = new Set<string>()
  const firstInit = firstName[0].toUpperCase()
  initials.add(`${firstInit}. ${lastName}`)
  if (lastName.toLowerCase() !== coreSurname.toLowerCase()) {
    initials.add(`${firstInit}. ${coreSurname}`)
  }
  if (middleParts.length > 0 && middleParts.every((m) => !SURNAME_PARTICLES.has(m.toLowerCase()))) {
    const allInits = [firstName, ...middleParts].map((p) => `${p[0].toUpperCase()}.`).join(" ")
    initials.add(`${allInits} ${lastName}`)
    const compactInits = [firstName, ...middleParts].map((p) => `${p[0].toUpperCase()}.`).join("")
    initials.add(`${compactInits} ${lastName}`)
  }

  const alternateFullForms = new Set<string>()
  alternateFullForms.add(`${lastName}, ${firstName}`)
  if (rawTokens.length >= 3 && particleStart === rawTokens.length - 1) {
    // e.g. "Carlos Alvarez Morales" -> "Carlos Alvarez" and "Carlos Morales"
    alternateFullForms.add(`${firstName} ${rawTokens[1]}`)
    alternateFullForms.add(`${firstName} ${coreSurname}`)
  }
  if (lastName.toLowerCase() !== coreSurname.toLowerCase()) {
    alternateFullForms.add(`${firstName} ${coreSurname}`)
  }

  return {
    firstName,
    middleParts,
    lastName,
    coreSurname,
    initials: Array.from(initials),
    alternateFullForms: Array.from(alternateFullForms),
  }
}

/** A rule's id from its kind, its name in lower case and its page, so the same rule always gets the same id. */
export function ruleIdFor(rule: Pick<PersonMappingRule, "kind" | "mention" | "scopePage">): string {
  const scope = rule.scopePage ? rule.scopePage.toLowerCase() : "*"
  return `${rule.kind}::${rule.mention.trim().toLowerCase()}::${scope}`
}

/** Where the project's people rule book is stored. */
function rulesFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/people-rules.json`
}

/** Where the project's people resolver settings are stored. */
function configFilePath(projectPath: string): string {
  return `${normalizePath(projectPath)}/.llm-wiki/people-resolver-config.json`
}

/** Loads the resolver settings; returns the defaults when the file is missing or broken. */
export async function loadPeopleResolverConfig(projectPath: string): Promise<PeopleResolverConfig> {
  try {
    const text = await readFile(configFilePath(projectPath))
    return normalizePeopleResolverConfig(parseCommentedJson<unknown>(text))
  } catch {
    return { ...DEFAULT_PEOPLE_RESOLVER_CONFIG, extraStopWords: [] }
  }
}

/** Saves the given settings on top of the current ones, keeping the file's comments, and returns the result. */
export async function savePeopleResolverConfig(
  projectPath: string,
  config: Partial<PeopleResolverConfig>,
): Promise<PeopleResolverConfig> {
  const pp = normalizePath(projectPath)
  const path = configFilePath(pp)
  const existingText = await readFile(path).catch(() => null)
  const current = await loadPeopleResolverConfig(pp)
  const merged = normalizePeopleResolverConfig({ ...current, ...config })
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFileAtomic(
    path,
    stringifyCommentedJson(merged, {
      defaultHeader: PEOPLE_CONFIG_FILE_HEADER,
      existingText,
    }),
  )
  return merged
}

/**
 * Reads rules from the rule book. In strict mode, used for text the user edited, a bad rule throws a clear
 * error; otherwise bad rules are skipped.
 */
export function parsePeopleRulesPayload(raw: unknown, strict = false): PersonMappingRule[] {
  if (strict && !(Array.isArray(raw) || (isRecord(raw) && Array.isArray(raw.rules)))) {
    throw new Error('People rules file must be a JSON object with a "rules" array.')
  }
  const arr: readonly unknown[] = isRecord(raw) && Array.isArray(raw.rules)
    ? raw.rules
    : Array.isArray(raw)
      ? raw
      : []
  const out: PersonMappingRule[] = []
  for (let idx = 0; idx < arr.length; idx += 1) {
    const item: unknown = arr[idx]
    if (!isRecord(item)) {
      if (strict) throw new Error(`Rule at index ${idx} must be an object.`)
      continue
    }
    if (typeof item.mention !== "string" || !item.mention.trim()) {
      if (strict) throw new Error(`Rule at index ${idx} requires a non-empty "mention" string.`)
      continue
    }
    if (
      strict &&
      item.kind !== undefined &&
      item.kind !== "alias" &&
      item.kind !== "contextual" &&
      item.kind !== "ignore"
    ) {
      const kindText = typeof item.kind === "string" ? item.kind : JSON.stringify(item.kind)
      throw new Error(
        `Rule "${item.mention}" has invalid kind "${kindText}" (expected "alias", "contextual", or "ignore").`,
      )
    }
    const kind = item.kind === "contextual" || item.kind === "ignore" ? item.kind : "alias"
    const source = item.source === "ai" || item.source === "user" ? item.source : "deterministic"
    const rawSlug = typeof item.targetSlug === "string" && item.targetSlug.trim()
      ? item.targetSlug.trim().replace(/\.md$/i, "").replace(/^wiki\//i, "").replace(/^people\//i, "")
      : undefined
    const rawRel = typeof item.targetRelNoExt === "string" && item.targetRelNoExt.trim()
      ? item.targetRelNoExt.trim().replace(/\.md$/i, "").replace(/^wiki\//i, "")
      : undefined
    const targetSlug = rawSlug ?? (rawRel ? rawRel.split("/").pop() : undefined)
    const targetRelNoExt = rawRel ?? (targetSlug ? `people/${targetSlug}` : undefined)
    if (strict && kind !== "ignore" && !targetSlug) {
      throw new Error(
        `Rule "${item.mention}" (${kind}) requires "targetSlug" (for example "robert-martin").`,
      )
    }
    const rule: PersonMappingRule = {
      id: typeof item.id === "string" && item.id
        ? item.id
        : ruleIdFor({
            kind,
            mention: item.mention,
            scopePage: typeof item.scopePage === "string" ? item.scopePage : undefined,
          }),
      kind,
      mention: item.mention.trim(),
      targetSlug,
      targetRelNoExt,
      scopePage: typeof item.scopePage === "string" && item.scopePage ? item.scopePage : undefined,
      requiredTopics: Array.isArray(item.requiredTopics)
        ? item.requiredTopics.filter((x): x is string => typeof x === "string")
        : undefined,
      requiredCollaborators: Array.isArray(item.requiredCollaborators)
        ? item.requiredCollaborators.filter((x): x is string => typeof x === "string")
        : undefined,
      source,
      confidence: typeof item.confidence === "number" ? item.confidence : undefined,
      reason: typeof item.reason === "string" ? item.reason : undefined,
      updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : 0,
    }
    out.push(rule)
  }
  return out
}

/** Loads the rule book; returns no rules when the file is missing or broken. */
export async function loadPeopleRules(projectPath: string): Promise<PersonMappingRule[]> {
  try {
    const raw = parseCommentedJson<unknown>(await readFile(rulesFilePath(projectPath)))
    return parsePeopleRulesPayload(raw, false)
  } catch {
    return []
  }
}

/**
 * Saves the rules sorted by name, one per id. A rule the user made is never replaced by an automatic
 * rule with the same id.
 */
export async function savePeopleRules(
  projectPath: string,
  rules: readonly PersonMappingRule[],
): Promise<PersonMappingRule[]> {
  const pp = normalizePath(projectPath)
  const path = rulesFilePath(pp)
  const existingText = await readFile(path).catch(() => null)
  const byId = new Map<string, PersonMappingRule>()
  for (const r of rules) {
    const id = ruleIdFor(r)
    const prev = byId.get(id)
    // User rules always win over AI or deterministic rules.
    if (prev && prev.source === "user" && r.source !== "user") continue
    byId.set(id, { ...r, id })
  }
  const sorted = Array.from(byId.values()).sort(
    (a, b) => a.mention.localeCompare(b.mention) || (a.scopePage ?? "").localeCompare(b.scopePage ?? ""),
  )
  await createDirectory(`${pp}/.llm-wiki`)
  const payload: PeopleRulebookFile = { version: 1, rules: sorted }
  await writeFileAtomic(
    path,
    stringifyCommentedJson(payload, {
      defaultHeader: PEOPLE_RULES_FILE_HEADER,
      existingText,
    }),
  )
  return sorted
}

/** The rule book as text for the editor, with its explaining header; an empty rule book when there is no file. */
export async function readPeopleRulesFileText(projectPath: string): Promise<string> {
  const path = rulesFilePath(projectPath)
  const existing = await readFile(path).catch(() => null)
  if (existing !== null) {
    try {
      return ensureCommentHeaderOnRawJson(existing, PEOPLE_RULES_FILE_HEADER).formattedText
    } catch {
      return existing
    }
  }
  const emptyPayload: PeopleRulebookFile = { version: 1, rules: [] }
  return stringifyCommentedJson(emptyPayload, {
    defaultHeader: PEOPLE_RULES_FILE_HEADER,
  })
}

/** Saves rule book text the user edited by hand. Throws when a rule is not valid. */
export async function savePeopleRulesFileText(
  projectPath: string,
  rawText: string,
): Promise<{ rules: PersonMappingRule[]; text: string }> {
  const { parsed, formattedText } = ensureCommentHeaderOnRawJson(
    rawText,
    PEOPLE_RULES_FILE_HEADER,
  )
  const rules = parsePeopleRulesPayload(parsed, true)
  const pp = normalizePath(projectPath)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFileAtomic(rulesFilePath(pp), formattedText)
  return { rules, text: formattedText }
}

/** The settings file as text for the editor, with its explaining header; the defaults when there is no file. */
export async function readPeopleResolverConfigFileText(projectPath: string): Promise<string> {
  const path = configFilePath(projectPath)
  const existing = await readFile(path).catch(() => null)
  if (existing !== null) {
    try {
      return ensureCommentHeaderOnRawJson(existing, PEOPLE_CONFIG_FILE_HEADER).formattedText
    } catch {
      return existing
    }
  }
  return stringifyCommentedJson(DEFAULT_PEOPLE_RESOLVER_CONFIG, {
    defaultHeader: PEOPLE_CONFIG_FILE_HEADER,
  })
}

/** Saves settings text the user edited by hand. Throws when it is not a JSON object. */
export async function savePeopleResolverConfigFileText(
  projectPath: string,
  rawText: string,
): Promise<{ config: PeopleResolverConfig; text: string }> {
  const { parsed, formattedText } = ensureCommentHeaderOnRawJson(
    rawText,
    PEOPLE_CONFIG_FILE_HEADER,
  )
  if (!isRecord(parsed)) {
    throw new Error("People resolver settings file must contain a JSON object {...}.")
  }
  const config = normalizePeopleResolverConfig(parsed)
  const pp = normalizePath(projectPath)
  await createDirectory(`${pp}/.llm-wiki`)
  await writeFileAtomic(configFilePath(pp), formattedText)
  return { config, text: formattedText }
}

/**
 * Writes the "Also known as" line between the resolver's own markers on a person page, replacing the old
 * one or adding it at the end. Does nothing when there are no other names.
 */
export function upsertOwnedAliasesBlock(content: string, aliases: readonly string[]): string {
  const unique = Array.from(new Set(aliases.map((a) => a.trim()).filter(Boolean))).sort()
  if (unique.length === 0) return content
  const block = `${PEOPLE_ALIAS_START}\nAlso known as: ${unique.join(", ")}\n${PEOPLE_ALIAS_END}`
  const sIdx = content.indexOf(PEOPLE_ALIAS_START)
  const eIdx = content.indexOf(PEOPLE_ALIAS_END)
  if (sIdx !== -1 && eIdx > sIdx) {
    return `${content.slice(0, sIdx)}${block}${content.slice(eIdx + PEOPLE_ALIAS_END.length)}`
  }
  return `${content.trimEnd()}\n\n${block}\n`
}

/** Escapes characters that have a special meaning in a regular expression, so the text is matched as it is. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Applies `replacer` to the parts of a line that are not links, inline code, web addresses or comments. */
export function replaceOutsideProtectedSpans(
  line: string,
  replacer: (segment: string) => string,
): string {
  const protectedRe = /(\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)|`[^`]+`|https?:\/\/\S+|<!--[\s\S]*?-->)/g
  let out = ""
  let lastIndex = 0
  for (const match of line.matchAll(protectedRe)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) {
      out += replacer(line.slice(lastIndex, idx))
    }
    out += match[0]
    lastIndex = idx + match[0].length
  }
  if (lastIndex < line.length) {
    out += replacer(line.slice(lastIndex))
  }
  return out
}

/**
 * Replaces unlinked occurrences of `mention` inside a Markdown page's body (preserving frontmatter,
 * headings, code blocks, owned sections, and existing wiki/markdown links).
 */
export function applyMentionLinkToPageContent(
  content: string,
  mention: string,
  targetRelNoExt: string,
  caseInsensitive: boolean = false,
): { content: string; replacements: number } {
  const trimmedMention = mention.trim()
  if (!trimmedMention || !targetRelNoExt) return { content, replacements: 0 }

  const fmMatch = content.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/)
  const fmHeader = fmMatch?.[0] ?? ""
  const bodyText = content.slice(fmHeader.length)
  const lines = bodyText.split("\n")

  let inFence = false
  let inOwnedComment = false
  let replacements = 0
  const flags = caseInsensitive ? "gi" : "g"
  const pattern = new RegExp(`(?<![\\w/])(${escapeRegExp(trimmedMention)})(?![\\w@])`, flags)

  const updatedLines = lines.map((rawLine) => {
    const trimmed = rawLine.trim()
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence
      return rawLine
    }
    if (/<!--\s*[^>]+\s*:start\s*-->/i.test(trimmed)) inOwnedComment = true
    if (inFence || inOwnedComment || trimmed.startsWith("#")) {
      if (/<!--\s*[^>]+\s*:end\s*-->/i.test(trimmed)) inOwnedComment = false
      return rawLine
    }
    return replaceOutsideProtectedSpans(rawLine, (seg) =>
      seg.replace(pattern, (found) => {
        replacements += 1
        return `[[${targetRelNoExt}|${found}]]`
      }),
    )
  })

  if (replacements === 0) return { content, replacements: 0 }
  return {
    content: `${fmHeader}${updatedLines.join("\n")}`,
    replacements,
  }
}

/**
 * Creates a person page in `wiki/people/` when it does not exist. When it does exist, only adds any new
 * other names to its "Also known as" line.
 */
export async function ensurePersonBasePage(
  projectPath: string,
  options: {
    title: string
    emails?: string[]
    aliases?: string[]
    summary?: string
    sources?: string[]
    writeAuthor?: WriteAuthor
  },
): Promise<{ slug: string; relPath: string; relNoExt: string; fullPath: string; created: boolean }> {
  const pp = normalizePath(projectPath)
  const cleanTitle = normalizePersonDisplayName(options.title) || options.title.trim()
  const slug = personSlugFromTitle(cleanTitle)
  const relNoExt = `people/${slug}`
  const relPath = `wiki/${relNoExt}.md`
  const fullPath = `${pp}/${relPath}`

  const runWrite = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (options.writeAuthor) {
      return withWriteAuthor(options.writeAuthor, fn)
    }
    return fn()
  }

  let exists = false
  try {
    exists = await fileExists(fullPath)
  } catch {
    try {
      await readFile(fullPath)
      exists = true
    } catch {
      exists = false
    }
  }

  if (exists) {
    if (options.aliases && options.aliases.length > 0) {
      const existing = await readFile(fullPath).catch(() => "")
      if (existing) {
        const { frontmatter } = parseFrontmatter(existing)
        const existingOwned = existing
          .split(/\r?\n/)
          .filter((l) => l.trim().toLowerCase().startsWith("also known as:"))
          .flatMap((l) => l.trim().slice("also known as:".length).split(","))
          .map((s) => s.trim())
          .filter(Boolean)
        const fmAliases = Array.isArray(frontmatter?.aliases) ? frontmatter.aliases.map(String) : []
        const merged = Array.from(new Set([...existingOwned, ...fmAliases, ...options.aliases]))
        const updated = upsertOwnedAliasesBlock(existing, merged)
        if (updated !== existing) {
          await runWrite(() => writeFile(fullPath, updated))
        }
      }
    }
    return { slug, relPath, relNoExt, fullPath, created: false }
  }

  await runWrite(() => createDirectory(`${pp}/wiki/people`))
  const today = new Date().toISOString().slice(0, 10)
  const emails = Array.from(new Set((options.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean)))
  const aliases = Array.from(
    new Set((options.aliases ?? []).map((a) => a.trim()).filter((a) => a && a.toLowerCase() !== cleanTitle.toLowerCase())),
  )
  const sources = Array.from(new Set((options.sources ?? []).map((s) => s.trim()).filter(Boolean)))

  const fmLines = [
    "---",
    "type: person",
    `title: "${cleanTitle.replace(/"/g, '\\"')}"`,
    `created: ${today}`,
    `updated: ${today}`,
    ...(aliases.length > 0 ? [`aliases: [${aliases.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(", ")}]`] : []),
    ...(sources.length > 0 ? [`sources: [${sources.slice(0, 10).map((s) => `"${s.replace(/"/g, '\\"')}"`).join(", ")}]`] : []),
    "tags: [person]",
    "---",
    "",
    `# ${cleanTitle}`,
    "",
  ]
  if (emails.length > 0) {
    fmLines.push(`- Email: ${emails.join(", ")}`, "")
  }
  if (options.summary?.trim()) {
    fmLines.push(options.summary.trim(), "")
  } else {
    fmLines.push(`Person page for ${cleanTitle}.`, "")
  }

  let pageContent = `${fmLines.join("\n").trimEnd()}\n`
  if (aliases.length > 0) {
    pageContent = upsertOwnedAliasesBlock(pageContent, aliases)
  }

  await runWrite(() => writeFile(fullPath, pageContent))

  // Also register in wiki/index.md when index.md already exists.
  const indexPath = `${pp}/wiki/index.md`
  const indexContent = await readFile(indexPath).catch(() => null)
  if (indexContent !== null && !indexContent.includes(`[[${relNoExt}`)) {
    const entry = `- [[${relNoExt}|${cleanTitle}]]`
    const nextIndex = indexContent.includes("## People\n")
      ? indexContent.replace("## People\n", `## People\n${entry}\n`)
      : `${indexContent.trimEnd()}\n\n## People\n${entry}\n`
    await runWrite(() => writeFile(indexPath, nextIndex))
  }

  return { slug, relPath, relNoExt, fullPath, created: true }
}
