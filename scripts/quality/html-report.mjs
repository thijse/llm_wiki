// @ts-check
// HTML report without I/O: baseline by rule, baseline changes from git history, recent runs. Every list is capped.
import { findingKey } from "./findings.mjs"

/**
 * @typedef {import("./findings.mjs").Baseline} Baseline
 * @typedef {import("./findings.mjs").BaselineEntry} BaselineEntry
 * @typedef {import("./findings.mjs").Finding} Finding
 * @typedef {{ entry: BaselineEntry, delta: number }} EntryChange
 * @typedef {{ added: EntryChange[], removed: EntryChange[] }} BaselineDiff
 * @typedef {{ commit: string, date: string, subject: string, diff: BaselineDiff }} HistoryItem
 * @typedef {{ kind: "lint", at: string, commit: string, tools: string[], changed: string | null, mode: string, status: string,
 *   counts: Record<string, number>, block: Finding[], review: Finding[], failures: string[], durationsMs: Record<string, number> }} LintRun
 * @typedef {{ kind: "check", at: string, commit: string, level: string, status: string,
 *   steps: { name: string, status: string, minutes?: number }[], advice: { path: string, why: string }[] }} CheckRun
 * @typedef {LintRun | CheckRun} RunRecord
 */

export const LIMITS = { runs: 20, history: 25, entriesPerChange: 15, findingsPerRun: 40, filesPerRule: 25, keptRuns: 200 }

/**
 * Entries added to or removed from the baseline (a count change counts as the difference).
 * @param {Baseline | null} before
 * @param {Baseline | null} after
 * @returns {BaselineDiff}
 */
export function diffBaselines(before, after) {
  const index = (/** @type {Baseline | null} */ b) => new Map((b?.findings ?? []).map((e) => [findingKey(e), e]))
  const old = index(before)
  const now = index(after)
  /** @type {EntryChange[]} */
  const added = []
  /** @type {EntryChange[]} */
  const removed = []
  for (const [key, e] of now) {
    const delta = e.count - (old.get(key)?.count ?? 0)
    if (delta > 0) added.push({ entry: e, delta })
    else if (delta < 0) removed.push({ entry: e, delta: -delta })
  }
  for (const [key, e] of old) if (!now.has(key)) removed.push({ entry: e, delta: e.count })
  return { added, removed }
}

/**
 * Keep the newest `max` lines of the run log.
 * @param {string[]} lines
 * @param {number} max
 */
export function trimRunLog(lines, max = LIMITS.keptRuns) {
  const kept = lines.filter((l) => l.trim())
  return kept.slice(Math.max(0, kept.length - max))
}

/** @param {unknown} s */
export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c)
}

/**
 * @template T
 * @param {T[]} items
 * @param {number} max
 * @param {(item: T) => string} render
 */
function capped(items, max, render) {
  const shown = items.slice(0, max).map(render).join("")
  return items.length > max ? `${shown}<li class="more">… ${items.length - max} more</li>` : shown
}

/** @param {Baseline} baseline */
function byToolAndRule(baseline) {
  /** @type {Map<string, Map<string, BaselineEntry[]>>} */
  const tools = new Map()
  for (const e of baseline.findings) {
    const rules = tools.get(e.tool) ?? new Map()
    rules.set(e.rule, [...(rules.get(e.rule) ?? []), e])
    tools.set(e.tool, rules)
  }
  const sum = (/** @type {BaselineEntry[]} */ es) => es.reduce((n, e) => n + e.count, 0)
  return [...tools.entries()]
    .map(([tool, rules]) => ({
      tool,
      total: sum([...rules.values()].flat()),
      rules: [...rules.entries()].map(([rule, entries]) => ({ rule, entries, total: sum(entries) })).sort((a, b) => b.total - a.total),
    }))
    .sort((a, b) => b.total - a.total)
}

/** Rule label; Clippy rules already carry their tool (`clippy::todo`). */
const label = (/** @type {string} */ tool, /** @type {string} */ rule) => (rule.startsWith(`${tool}::`) ? rule : `${tool}:${rule}`)

/** @param {EntryChange[]} changes */
function rulesOf(changes) {
  /** @type {Record<string, number>} */
  const counts = {}
  for (const c of changes) {
    const key = label(c.entry.tool, c.entry.rule)
    counts[key] = (counts[key] ?? 0) + c.delta
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])
}

/** @param {EntryChange} c */
const changeItem = (c) =>
  `<li><code>${escapeHtml(c.entry.path)}</code> ${escapeHtml(label(c.entry.tool, c.entry.rule))} ×${c.delta}${c.entry.reason ? ` <span class="reason">${escapeHtml(c.entry.reason)}</span>` : ""}</li>`

/** @param {Finding} f */
const findingItem = (f) =>
  `<li><code>${escapeHtml(f.path)}${f.line ? `:${f.line}` : ""}</code> ${escapeHtml(label(f.tool, f.rule))} ${escapeHtml(f.message)}</li>`

/** @param {string} status */
const badge = (status) => `<span class="badge ${escapeHtml(status.toLowerCase().replace(/\s+/g, "-"))}">${escapeHtml(status)}</span>`

/** @param {RunRecord} r */
function runRow(r) {
  const when = escapeHtml(r.at.replace("T", " ").slice(0, 16))
  if (r.kind === "check") {
    const steps = r.steps.map((s) => `${escapeHtml(s.name)} ${escapeHtml(s.status)}${s.minutes !== undefined ? ` ${s.minutes.toFixed(1)}m` : ""}`).join(", ")
    const advice = r.advice.length ? `<br><span class="reason">full advised: ${escapeHtml(r.advice.map((a) => a.path).join(", "))}</span>` : ""
    return `<tr><td>${when}</td><td>${escapeHtml(r.commit.slice(0, 8))}</td><td>check ${escapeHtml(r.level)}</td><td>${badge(r.status)}</td><td>${steps}${advice}</td></tr>`
  }
  const c = r.counts
  const summary = `${c.block ?? 0} block, ${c.review ?? 0} review, ${c.report ?? 0} report, ${c.accepted ?? 0} accepted${r.failures.length ? `, ${r.failures.length} tool failures` : ""}`
  const details =
    r.block.length + r.review.length + r.failures.length > 0
      ? `<details><summary>${summary}</summary><ul>${r.failures.map((f) => `<li class="fail">${escapeHtml(f)}</li>`).join("")}${capped([...r.block, ...r.review], LIMITS.findingsPerRun, findingItem)}</ul></details>`
      : summary
  const scope = `${r.mode === "check" ? "lint" : r.mode} ${r.tools.join(",")}${r.changed ? ` (changed since ${r.changed})` : ""}`
  return `<tr><td>${when}</td><td>${escapeHtml(r.commit.slice(0, 8))}</td><td>${escapeHtml(scope)}</td><td>${badge(r.status)}</td><td>${details}</td></tr>`
}

/** @param {HistoryItem} h */
function historyRow(h) {
  const { added, removed } = h.diff
  const n = (/** @type {EntryChange[]} */ cs) => cs.reduce((s, c) => s + c.delta, 0)
  const top = [...rulesOf(removed).map(([k, v]) => `−${v} ${k}`), ...rulesOf(added).map(([k, v]) => `+${v} ${k}`)].slice(0, 3).join(", ")
  const list = (/** @type {string} */ title, /** @type {EntryChange[]} */ cs) => (cs.length ? `<h4>${title}</h4><ul>${capped(cs, LIMITS.entriesPerChange, changeItem)}</ul>` : "")
  return `<tr><td class="nw">${escapeHtml(h.date)}</td><td>${escapeHtml(h.commit.slice(0, 8))}</td><td>${escapeHtml(h.subject)}</td><td class="num fixed">${n(removed) ? `−${n(removed)}` : ""}</td><td class="num accepted">${n(added) ? `+${n(added)}` : ""}</td><td><details><summary>${escapeHtml(top)}</summary>${list("Removed (fixed or pruned)", removed)}${list("Accepted", added)}</details></td></tr>`
}

/**
 * @param {{ generatedAt: string, commit: string, branch: string, baseline: Baseline, history: HistoryItem[], runs: RunRecord[] }} input
 */
export function renderReport({ generatedAt, commit, branch, baseline, history, runs }) {
  const tools = byToolAndRule(baseline)
  const total = tools.reduce((n, t) => n + t.total, 0)
  const recent = [...runs].reverse().slice(0, LIMITS.runs)
  const lastLint = recent.find((r) => r.kind === "lint" && r.mode === "check" && !r.changed)
  const lastCheck = (/** @type {string} */ level) => recent.find((r) => r.kind === "check" && r.level === level)
  const levels = [...new Set(runs.filter((r) => r.kind === "check").map((r) => /** @type {CheckRun} */ (r).level))]
  const cards = [
    `<div class="card"><div class="big">${total}</div>accepted findings in the baseline</div>`,
    ...tools.map((t) => `<div class="card"><div class="big">${t.total}</div>${escapeHtml(t.tool)}</div>`),
    lastLint ? `<div class="card">${badge(lastLint.status)}<br>last full lint run<br>${escapeHtml(lastLint.at.slice(0, 16).replace("T", " "))}</div>` : "",
    ...levels.map((l) => {
      const r = lastCheck(l)
      return r ? `<div class="card">${badge(r.status)}<br>last ${escapeHtml(l)} check<br>${escapeHtml(r.at.slice(0, 16).replace("T", " "))}</div>` : ""
    }),
  ].join("")
  const ruleRows = tools
    .map(
      (t) =>
        `<tr class="tool"><th colspan="4">${escapeHtml(t.tool)} (${t.total})</th></tr>` +
        t.rules
          .map((r) => {
            const reasons = [...new Set(r.entries.map((e) => e.reason).filter(Boolean))]
            const expires = r.entries.map((e) => e.expires).filter(Boolean).sort()[0]
            const files = [...r.entries].sort((a, b) => b.count - a.count)
            return `<tr><td>${escapeHtml(r.rule)}</td><td class="num">${r.total}</td><td>${reasons.map((x) => `<span class="reason">${escapeHtml(x)}</span>`).join("<br>")}${expires ? `<br>expires ${escapeHtml(expires)}` : ""}</td><td><details><summary>${files.length} files</summary><ul>${capped(files, LIMITS.filesPerRule, (e) => `<li><code>${escapeHtml(e.path)}</code> ×${e.count}</li>`)}</ul></details></td></tr>`
          })
          .join(""),
    )
    .join("")
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Quality report</title>
<style>
body{font:14px/1.45 system-ui,sans-serif;margin:24px;color:#1f2328;max-width:1200px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px;border-bottom:1px solid #d0d7de;padding-bottom:4px}h4{margin:8px 0 2px}
.meta{color:#656d76}.cards{display:flex;flex-wrap:wrap;gap:10px;margin-top:14px}.card{border:1px solid #d0d7de;border-radius:6px;padding:8px 12px;min-width:120px}
.big{font-size:22px;font-weight:600}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #eaeef2;padding:4px 8px;text-align:left;vertical-align:top}
tr.tool th{background:#f6f8fa}.num{text-align:right;white-space:nowrap}td.nw{white-space:nowrap}.fixed{color:#1a7f37}.accepted{color:#9a6700}
.badge{border-radius:10px;padding:0 8px;font-size:12px;font-weight:600;background:#eaeef2}.pass{background:#dafbe1;color:#1a7f37}.fail,.tool-failure{background:#ffebe9;color:#cf222e}
li.fail{color:#cf222e}.reason{color:#656d76;font-style:italic}.more{color:#656d76}code{font-size:12px}ul{margin:4px 0;padding-left:20px}summary{cursor:pointer}
</style></head><body>
<h1>Quality report</h1>
<div class="meta">${escapeHtml(branch)} @ ${escapeHtml(commit.slice(0, 8))} · generated ${escapeHtml(generatedAt.slice(0, 16).replace("T", " "))} · regenerated after every <code>run.mjs</code> and <code>check.mjs</code> run</div>
<div class="cards">${cards}</div>
<h2>Recent runs</h2>
${recent.length ? `<table><tr><th>When</th><th>Commit</th><th>What</th><th>Status</th><th>Result</th></tr>${recent.map(runRow).join("")}</table>` : "<p>No runs recorded yet.</p>"}
<h2>Baseline changes (git history)</h2>
<p class="meta">Removed entries are fixed (or pruned) findings; added entries were accepted, with their reason. Newest ${LIMITS.history} changes.</p>
${history.length ? `<table><tr><th>Date</th><th>Commit</th><th>Message</th><th>Fixed</th><th>Accepted</th><th>Rules</th></tr>${history.slice(0, LIMITS.history).map(historyRow).join("")}</table>` : "<p>No committed baseline changes yet.</p>"}
<h2>Accepted findings by rule</h2>
${ruleRows ? `<table><tr><th>Rule</th><th>Count</th><th>Reason</th><th>Files</th></tr>${ruleRows}</table>` : "<p>The baseline is empty.</p>"}
</body></html>
`
}
