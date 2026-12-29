// @ts-check
// Finds wording that reads as AI-written (AGENTS.md "Writing"): filler words, arrows and dashes in place of words.
// Findings are warnings: shown for review, never blocking, because only a person can judge a sentence.

/** @typedef {{ rule: string, path: string, message: string, severity: "warning", line: number }} PlainFinding */

/** Filler words and phrases, each with a plainer suggestion. Matched as whole words, ignoring case. */
export const AI_PHRASES = /** @type {const} */ ([
  ["leverage", "use"],
  ["leverages", "uses"],
  ["leveraged", "used"],
  ["leveraging", "using"],
  ["robust", "reliable, or say what it survives"],
  ["seamless", "say what happens instead"],
  ["seamlessly", "say what happens instead"],
  ["comprehensive", "complete, or say what it covers"],
  ["utilize", "use"],
  ["utilizes", "uses"],
  ["delve", "look at"],
  ["empower", "let"],
  ["empowers", "lets"],
  ["streamline", "simplify, or say what gets faster"],
  ["streamlined", "simpler"],
  ["cutting-edge", "new"],
  ["game-changer", "say what changes"],
  ["supercharge", "say what gets faster"],
  ["effortless", "easy"],
  ["effortlessly", "easily"],
  ["holistic", "whole"],
  ["synergy", "say how the parts work together"],
  ["pivotal", "important, or leave it out"],
  ["tapestry", "say what it is"],
  ["testament to", "shows"],
  ["it's worth noting", "leave it out"],
  ["it is worth noting", "leave it out"],
  ["in today's", "leave it out"],
  ["a wide range of", "many"],
  ["best-in-class", "say what is better"],
])

const ESCAPE = /[.*+?^${}()|[\]\\]/g
const PHRASE_PATTERNS = AI_PHRASES.map(([phrase, instead]) => ({
  phrase,
  instead,
  pattern: new RegExp(`(?<![\\p{L}-])${phrase.replace(ESCAPE, "\\$&")}(?![\\p{L}-])`, "giu"),
}))

const ARROWS = /[→⇒⟶➔]/g

/**
 * Findings for one line of prose (code already removed).
 * @param {string} prose
 * @param {string} path
 * @param {number} line
 * @returns {PlainFinding[]}
 */
export function checkProse(prose, path, line) {
  /** @type {PlainFinding[]} */
  const findings = []
  for (const { phrase, instead, pattern } of PHRASE_PATTERNS) {
    for (const _ of prose.matchAll(pattern)) findings.push({ rule: "ai-wording", path, message: `"${phrase}": ${instead}`, severity: "warning", line })
  }
  for (const _ of prose.matchAll(ARROWS)) findings.push({ rule: "arrow-for-words", path, message: "an arrow in a sentence: write the words (then, becomes, leads to, in)", severity: "warning", line })
  for (const _ of prose.matchAll(/—/g)) findings.push({ rule: "em-dash", path, message: "a long dash (—): use a full stop, a comma or brackets", severity: "warning", line })
  return findings
}

/**
 * Markdown: prose only. Fenced code blocks, inline code, link targets and HTML comments are skipped.
 * @param {string} text
 * @param {string} path
 * @returns {PlainFinding[]}
 */
export function findInMarkdown(text, path) {
  /** @type {PlainFinding[]} */
  const findings = []
  let fence = false
  text.split(/\r?\n/).forEach((raw, i) => {
    if (/^\s*(```|~~~)/.test(raw)) {
      fence = !fence
      return
    }
    if (fence) return
    const prose = raw
      .replace(/`[^`]*`/g, "")
      .replace(/\]\([^)]*\)/g, "]")
      .replace(/<!--.*?-->/g, "")
      // A word in quotes is mentioned, not used: "avoid words like "leverage"".
      .replace(/"[^"]{1,40}"/g, "")
    findings.push(...checkProse(prose, path, i + 1))
  })
  return findings
}

/**
 * JSON with text for people (translation bundles, plugin manifests): only the values of the given keys,
 * or of every key when `keys` is null. Works line by line, so line numbers match the file.
 * @param {string} text
 * @param {string} path
 * @param {Set<string> | null} keys
 * @returns {PlainFinding[]}
 */
export function findInJsonStrings(text, path, keys) {
  /** @type {PlainFinding[]} */
  const findings = []
  text.split(/\r?\n/).forEach((raw, i) => {
    for (const m of raw.matchAll(/"([^"\\]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
      if (keys && !keys.has(m[1] ?? "")) continue
      findings.push(...checkProse(m[2] ?? "", path, i + 1))
    }
  })
  return findings
}
