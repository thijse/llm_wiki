// @ts-check
// Finds screen text written straight into TSX instead of going through a translation key.
import ts from "typescript"

/** @typedef {{ rule: string, path: string, message: string, severity: "warning", line: number }} UiTextFinding */

/** Attributes that people read or hear (screen readers). */
const TEXT_ATTRIBUTES = new Set(["title", "placeholder", "aria-label", "alt", "label"])

/**
 * True for text a translator would need to see: at least one word of two letters or more.
 * Symbols, numbers and single letters (such as "x" or "·") are left alone.
 * @param {string} s
 */
function looksLikeWords(s) {
  const t = s.trim()
  if (!/\p{L}{2,}/u.test(t)) return false
  // One technical token: an address, a path, a command name, an example ID, or an abbreviation such as "HTML".
  if (!/\s/.test(t) && (/[:/._@\-\d]/.test(t) || t === t.toUpperCase())) return false
  return true
}

/** @param {string} s */
function shorten(s) {
  const one = s.replace(/\s+/g, " ").trim()
  return one.length > 40 ? `${one.slice(0, 40)}...` : one
}

/**
 * @param {string} text TSX source
 * @param {string} path path used in the findings
 * @returns {UiTextFinding[]}
 */
export function findHardcodedUiText(text, path) {
  if (!path.endsWith(".tsx")) return []
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  /** @type {UiTextFinding[]} */
  const findings = []
  const line = (/** @type {ts.Node} */ n) => source.getLineAndCharacterOfPosition(n.getStart()).line + 1
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isJsxText(node) && looksLikeWords(node.text)) {
      findings.push({ rule: "hardcoded-ui-text", path, message: `text "${shorten(node.text)}" is not translated; use t("...") with a key in src/i18n`, severity: "warning", line: line(node) })
    }
    if (ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)) {
      const name = node.name.getText(source)
      if (TEXT_ATTRIBUTES.has(name) && looksLikeWords(node.initializer.text)) {
        findings.push({ rule: "hardcoded-ui-text", path, message: `${name}="${shorten(node.initializer.text)}" is not translated; use t("...") with a key in src/i18n`, severity: "warning", line: line(node) })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return findings
}
