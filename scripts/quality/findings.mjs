// @ts-check
// Language-neutral findings filter: baseline with counts, optional reason/expiry, and a block/review/report policy.

/**
 * @typedef {{ tool: string, rule: string, path: string, message: string, severity: string, line?: number }} Finding
 * @typedef {{ tool: string, rule: string, path: string, message: string, count: number, reason?: string, expires?: string }} BaselineEntry
 * @typedef {{ version: 1, findings: BaselineEntry[] }} Baseline
 * @typedef {{ block?: string[], report?: string[] }} Policy
 * @typedef {"block" | "review" | "report"} Outcome
 */

/** @param {string} message */
export function firstLine(message) {
  return (
    String(message)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? ""
  )
}

/**
 * @param {Finding} f
 * @returns {Finding}
 */
function normalizeFinding(f) {
  return { ...f, path: f.path.replace(/\\/g, "/").replace(/^\.\//, ""), message: firstLine(f.message) }
}

/** @param {{ tool: string, rule: string, path: string, message: string }} f */
export function findingKey(f) {
  return JSON.stringify([f.tool, f.rule, f.path, f.message])
}

/**
 * Policy entries are `tool:rule` or a bare rule name.
 * @param {Finding} f
 * @param {Policy} policy
 * @returns {Outcome}
 */
export function outcomeOf(f, policy) {
  const matches = (/** @type {string[] | undefined} */ list) => (list ?? []).some((p) => p === f.rule || p === `${f.tool}:${f.rule}`)
  if (matches(policy.report)) return "report"
  if (matches(policy.block)) return "block"
  return f.severity === "error" ? "block" : "review"
}

/**
 * @param {BaselineEntry} entry
 * @param {string} today ISO date (YYYY-MM-DD)
 */
function isExpired(entry, today) {
  return Boolean(entry.expires) && /** @type {string} */ (entry.expires) <= today
}

/**
 * Split findings into new (by outcome) and accepted ones.
 * @param {Finding[]} rawFindings
 * @param {Baseline} baseline
 * @param {{ policy?: Policy, today: string }} options
 */
export function applyBaseline(rawFindings, baseline, { policy = {}, today }) {
  const findings = rawFindings.map(normalizeFinding)
  /** @type {Map<string, BaselineEntry>} */
  const active = new Map()
  /** @type {BaselineEntry[]} */
  const expired = []
  for (const entry of baseline.findings) {
    if (isExpired(entry, today)) expired.push(entry)
    else active.set(findingKey(entry), entry)
  }
  /** @type {Map<string, number>} */
  const seen = new Map()
  /** @type {Record<Outcome, Finding[]>} */
  const fresh = { block: [], review: [], report: [] }
  /** @type {Finding[]} */
  const accepted = []
  for (const f of findings) {
    const key = findingKey(f)
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    const entry = active.get(key)
    if (entry && n <= entry.count) accepted.push(f)
    else fresh[outcomeOf(f, policy)].push(f)
  }
  /** @type {BaselineEntry[]} */
  const resolved = []
  for (const [key, entry] of active) {
    const now = seen.get(key) ?? 0
    if (now < entry.count) resolved.push({ ...entry, count: entry.count - now })
  }
  return { new: fresh, accepted, expired, resolved }
}

/**
 * Baseline accepting every current finding. Entries that were already accepted (and not expired) keep their
 * reason/expires; new or re-accepted entries get the given defaults.
 * @param {Finding[]} rawFindings
 * @param {Baseline} [previous]
 * @param {{ reason?: string, expires?: string, today?: string }} [defaults]
 * @returns {Baseline}
 */
export function buildBaseline(rawFindings, previous, defaults = {}) {
  /** @type {Map<string, BaselineEntry>} */
  const old = new Map((previous?.findings ?? []).map((e) => [findingKey(e), e]))
  /** @type {Map<string, BaselineEntry>} */
  const entries = new Map()
  for (const f of rawFindings.map(normalizeFinding)) {
    const key = findingKey(f)
    const existing = entries.get(key)
    if (existing) {
      existing.count++
      continue
    }
    /** @type {BaselineEntry} */
    const entry = { tool: f.tool, rule: f.rule, path: f.path, message: f.message, count: 1 }
    const prev = old.get(key)
    const keep = prev && !(defaults.today && isExpired(prev, defaults.today))
    const reason = keep ? prev.reason : defaults.reason
    const expires = keep ? prev.expires : defaults.expires
    if (reason) entry.reason = reason
    if (expires) entry.expires = expires
    entries.set(key, entry)
  }
  const sorted = [...entries.values()].sort((a, b) => findingKey(a).localeCompare(findingKey(b)))
  return { version: 1, findings: sorted }
}

/**
 * Remove resolved occurrences only; never accepts new findings.
 * @param {Baseline} baseline
 * @param {BaselineEntry[]} resolved
 * @returns {Baseline}
 */
export function pruneBaseline(baseline, resolved) {
  const drop = new Map(resolved.map((e) => [findingKey(e), e.count]))
  const findings = baseline.findings
    .map((e) => ({ ...e, count: e.count - (drop.get(findingKey(e)) ?? 0) }))
    .filter((e) => e.count > 0)
  return { version: 1, findings }
}
