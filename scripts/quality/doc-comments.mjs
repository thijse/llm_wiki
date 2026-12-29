// @ts-check
// Finds files and functions without the description comment that AGENTS.md asks for, in TypeScript and Rust.
import ts from "typescript"

/** @typedef {{ rule: string, path: string, message: string, severity: "warning", line: number }} DocFinding */

/** Comments that are tool directives, not descriptions. */
const DIRECTIVE = /^\s*(\/\/\s*@ts-|\/\/\/\s*<reference|\/\/\s*(eslint|oxlint|prettier)-|\/\*\s*(eslint|oxlint|prettier)-|#!)/

/**
 * True when one of the comments in the ranges is a real description.
 * @param {string} text
 * @param {ts.CommentRange[] | undefined} ranges
 */
function hasDescription(text, ranges) {
  return (ranges ?? []).some((r) => !DIRECTIVE.test(text.slice(r.pos, r.end)))
}

/** @param {string} path @param {string} what @param {number} line @returns {DocFinding} */
function missingFunction(path, what, line) {
  return { rule: "missing-function-description", path, message: `${what} has no description comment above it`, severity: "warning", line }
}

/**
 * TypeScript: the file needs a comment at the top, and every top-level function (a function declaration,
 * or an exported constant holding an arrow function or function expression) needs a comment above it.
 * @param {string} text
 * @param {string} path
 * @returns {DocFinding[]}
 */
export function findMissingTsDocs(text, path) {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind)
  /** @type {DocFinding[]} */
  const findings = []
  if (source.statements.length > 0 && !hasDescription(text, ts.getLeadingCommentRanges(text, 0))) {
    findings.push({ rule: "missing-file-description", path, message: "the file has no description comment at the top", severity: "warning", line: 1 })
  }
  const lineOf = (/** @type {ts.Node} */ n) => source.getLineAndCharacterOfPosition(n.getStart()).line + 1
  const commented = (/** @type {ts.Node} */ n) => hasDescription(text, ts.getLeadingCommentRanges(text, n.getFullStart()))
  // Overloads: the comment sits on the first signature, not on the implementation.
  /** @type {Map<string, boolean>} */
  const overloadDoc = new Map()
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement)) {
      const name = statement.name?.text ?? "default"
      if (!statement.body) {
        if (!overloadDoc.has(name)) overloadDoc.set(name, commented(statement))
        continue
      }
      const documented = overloadDoc.get(name) ?? commented(statement)
      if (!documented) findings.push(missingFunction(path, `function ${name}`, lineOf(statement)))
      continue
    }
    if (!ts.isVariableStatement(statement)) continue
    const exported = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    if (!exported) continue
    for (const decl of statement.declarationList.declarations) {
      const init = decl.initializer
      if (!init || !(ts.isArrowFunction(init) || ts.isFunctionExpression(init))) continue
      if (!commented(statement)) findings.push(missingFunction(path, `function ${decl.name.getText(source)}`, lineOf(statement)))
    }
  }
  return findings
}

const RUST_FN = /^\s*(pub(\([^)]*\))?\s+)?(const\s+)?(async\s+)?(unsafe\s+)?(extern\s+"[^"]*"\s+)?fn\s+(\w+)/

/**
 * Whether the lines above `index` hold a comment, looking past attributes such as `#[tauri::command]`.
 * @param {string[]} lines
 * @param {number} index
 */
function rustCommentAbove(lines, index) {
  for (let i = index - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? ""
    if (line.startsWith("//") || line.endsWith("*/")) return true
    // A blank line or the end of other code: nothing describes this function.
    if (line === "" || line.endsWith("{") || line.endsWith("}") || line.endsWith(";")) return false
  }
  return false
}

/**
 * Rust: the file needs a comment at the top (after inner attributes such as `#![allow]`), and every `pub`
 * function and every Tauri command needs a comment above it. Code after `#[cfg(test)]` is skipped.
 * @param {string} text
 * @param {string} path
 * @returns {DocFinding[]}
 */
export function findMissingRustDocs(text, path) {
  const all = text.split(/\r?\n/)
  const testStart = all.findIndex((l) => /^\s*#\[cfg\(test\)\]/.test(l))
  const lines = testStart >= 0 ? all.slice(0, testStart) : all
  /** @type {DocFinding[]} */
  const findings = []
  const first = lines.find((l) => l.trim() !== "" && !l.trim().startsWith("#!["))
  if (first !== undefined && !first.trim().startsWith("//")) {
    findings.push({ rule: "missing-file-description", path, message: "the file has no description comment at the top", severity: "warning", line: 1 })
  }
  lines.forEach((line, i) => {
    const match = RUST_FN.exec(line)
    if (!match) return
    const isPub = Boolean(match[1])
    let a = i - 1
    while (a >= 0 && /^\s*#\[/.test(lines[a] ?? "")) a--
    const isCommand = lines.slice(a + 1, i).some((l) => /#\[\s*tauri::command/.test(l))
    if (!isPub && !isCommand) return
    if (!rustCommentAbove(lines, i)) findings.push(missingFunction(path, `fn ${match[7]}`, i + 1))
  })
  return findings
}
