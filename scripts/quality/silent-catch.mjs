// @ts-check
// Finds promise error handlers that drop the error without a word, such as `.catch(() => {})`.
import ts from "typescript"

/** @typedef {{ rule: string, path: string, message: string, severity: "warning", line: number }} SilentCatchFinding */

const NOOP_NAMES = /^(noop|ignore|ignoreError)$/i

/**
 * True when the handler does nothing with the error. A handler whose empty body holds a comment
 * counts as a deliberate choice: the comment is where the author says why the error does not matter.
 * @param {ts.Node} node
 * @param {string} text the whole source file
 */
export function isSilentHandler(node, text) {
  if (ts.isIdentifier(node)) return NOOP_NAMES.test(node.text)
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false
  const body = node.body
  if (ts.isBlock(body)) {
    if (body.statements.length > 0) return false
    const inner = text.slice(body.getStart() + 1, body.getEnd() - 1)
    return !/\/\/|\/\*/.test(inner)
  }
  if (body.kind === ts.SyntaxKind.NullKeyword) return true
  if (ts.isIdentifier(body) && body.text === "undefined") return true
  return ts.isVoidExpression(body) && ts.isNumericLiteral(body.expression)
}

/**
 * The called function without its arguments, so the message stays the same when arguments change.
 * @param {ts.Expression} expr
 */
function calleeName(expr) {
  let e = expr
  while (ts.isCallExpression(e) || ts.isAwaitExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression
  return e.getText().replace(/\s+/g, " ").slice(0, 80)
}

/**
 * @param {string} text TypeScript or TSX source
 * @param {string} path path used in the findings
 * @returns {SilentCatchFinding[]}
 */
export function findSilentCatches(text, path) {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind)
  /** @type {SilentCatchFinding[]} */
  const findings = []
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      const handler = method === "catch" ? node.arguments[0] : method === "then" ? node.arguments[1] : undefined
      if (handler && isSilentHandler(handler, text)) {
        findings.push({
          rule: "silent-catch",
          path,
          message: `.${method}() drops the error of ${calleeName(node.expression.expression)}; handle it, show it, or say why in a comment inside the handler`,
          severity: "warning",
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return findings
}
