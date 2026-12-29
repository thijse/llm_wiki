// @ts-check
// Logic only for the docs-sync check: which docs rules (quality/docs-map.json) a set of changed files touches,
// and whether each one was settled by a doc change or by a "Docs-checked:" line in a commit message.

/**
 * @typedef {{ id: string, code: string[], docs: string[], why?: string }} DocsRule
 * @typedef {{ rule: DocsRule, code: string[], status: "updated" | "checked" | "open", note?: string }} RuleState
 */

/** Shortest reason accepted after "Docs-checked:", so "ok" or "n/a" does not count. */
export const MIN_REASON = 15

/**
 * A pattern ending in "/" or "*" matches everything that starts with the part before it; any other pattern one exact path.
 * @param {string} path
 * @param {string} pattern
 */
export function matchPath(path, pattern) {
  if (pattern.endsWith("/")) return path.startsWith(pattern)
  if (pattern.endsWith("*")) return path.startsWith(pattern.slice(0, -1))
  return path === pattern
}

/** Tests and Markdown files never call for a doc update themselves. @param {string} path */
function isCodeChange(path) {
  return !/\.test\.[cm]?[jt]sx?$|(^|\/)(tests?|__tests__)\//.test(path) && !path.endsWith(".md")
}

/**
 * @param {any} map
 * @returns {string[]} problems (empty when valid)
 */
export function validateDocsMap(map) {
  if (!map || !Array.isArray(map.rules)) return ['docs map needs a "rules" list']
  const problems = []
  const ids = new Set()
  for (const rule of map.rules) {
    const label = `rule "${rule?.id}"`
    if (typeof rule?.id !== "string" || !/^[a-z][a-z0-9-]*$/.test(rule.id) || ids.has(rule.id)) problems.push(`${label}: needs a unique id of lowercase letters, digits and dashes`)
    ids.add(rule?.id)
    for (const key of ["code", "docs"]) {
      const list = rule?.[key]
      if (!Array.isArray(list) || list.length === 0 || list.some((/** @type {unknown} */ p) => typeof p !== "string" || !p)) problems.push(`${label}: "${key}" must be a non-empty list of paths`)
    }
  }
  return problems
}

/**
 * Reasons given in commit messages, by rule id ("all" settles every rule). A line looks like
 * "Docs-checked: plugin-api - only renamed a private helper".
 * @param {string[]} messages
 * @returns {Map<string, string>}
 */
export function docsCheckedLines(messages) {
  /** @type {Map<string, string>} */
  const reasons = new Map()
  for (const message of messages) {
    for (const match of message.matchAll(/^Docs-checked:\s*([a-z][a-z0-9-]*)\s+-\s+(.+?)\s*$/gim)) {
      if (match[2].length >= MIN_REASON) reasons.set(match[1].toLowerCase(), match[2])
    }
  }
  return reasons
}

/**
 * The state of every rule whose code changed: "updated" when one of its docs changed too, "checked" when a commit
 * message gives a reason, otherwise "open".
 * @param {DocsRule[]} rules
 * @param {string[]} changed repository-relative paths
 * @param {Map<string, string>} reasons from docsCheckedLines
 * @returns {RuleState[]}
 */
export function ruleStates(rules, changed, reasons) {
  /** @type {RuleState[]} */
  const states = []
  for (const rule of rules) {
    const isDoc = (/** @type {string} */ f) => rule.docs.some((d) => matchPath(f, d))
    const code = changed.filter((f) => isCodeChange(f) && !isDoc(f) && rule.code.some((c) => matchPath(f, c)))
    if (code.length === 0) continue
    const docs = changed.filter(isDoc)
    const reason = reasons.get(rule.id) ?? reasons.get("all")
    if (docs.length > 0) states.push({ rule, code, status: "updated", note: docs.join(", ") })
    else if (reason) states.push({ rule, code, status: "checked", note: reason })
    else states.push({ rule, code, status: "open" })
  }
  return states
}

/**
 * Text report. `pending` lists rules touched by uncommitted changes; they only inform, they never fail.
 * @param {{ states: RuleState[], pending?: RuleState[], scope: string }} input
 */
export function formatDocsSync({ states, pending = [], scope }) {
  const open = states.filter((s) => s.status === "open")
  const lines = [`docs-sync: ${open.length > 0 ? "FAIL" : "PASS"} ${states.length} rules touched, ${open.length} open (${scope})`]
  const files = (/** @type {string[]} */ list) => (list.length > 3 ? `${list.slice(0, 3).join(", ")} +${list.length - 3}` : list.join(", "))
  for (const s of states) {
    const label = { updated: "updated", checked: "checked", open: "OPEN   " }[s.status]
    lines.push(`  ${label} ${s.rule.id}: ${files(s.code)} changed${s.note ? `; ${s.status === "updated" ? "docs: " : "reason: "}${s.note}` : `; read ${s.rule.docs.join(", ")}`}`)
  }
  for (const s of pending) lines.push(`  to do   ${s.rule.id} (uncommitted): ${files(s.code)} changed; read ${s.rule.docs.join(", ")}`)
  const first = open[0] ?? pending[0]
  lines.push(
    first
      ? `next: read the docs listed for ${first.rule.id} and update what the change made wrong or incomplete. If nothing needs to change, add this line to the commit message: "Docs-checked: ${first.rule.id} - <why no doc change is needed>"`
      : "next: none",
  )
  return lines.join("\n")
}
