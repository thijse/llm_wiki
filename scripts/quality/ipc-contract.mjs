// @ts-check
// Static drift check between the Tauri command registry (Rust) and frontend invoke() calls.
import ts from "typescript"

/**
 * @typedef {{ tool: string, rule: string, path: string, message: string, severity: "error" | "warning" | "info", line?: number }} Finding
 * @typedef {{ name: string, optional: boolean }} CommandParam
 * @typedef {{ name: string, path: string, params: CommandParam[] | null }} Command
 * @typedef {{ command: string | null, keys: string[] | null, file: string, line: number }} InvokeCall
 */

const TOOL = "ipc-contract"

// Parameter types Tauri injects instead of deserializing from the invoke payload.
const INJECTED_TYPE = /^&?(?:tauri::)?(?:ipc::)?(?:AppHandle|State|Window|WebviewWindow|Webview|Channel|CommandScope|GlobalScope)\b|^(?:tauri::)?(?:ipc::)?Request\s*<\s*'/

/** @param {string} source */
export function stripRustComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "")
}

/**
 * Command paths listed in the first `generate_handler![...]` of the given Rust source.
 * @param {string} source
 * @returns {string[]}
 */
export function parseRegistry(source) {
  const text = stripRustComments(source)
  const match = /generate_handler!\s*\[([\s\S]*?)\]/.exec(text)
  if (!match) return []
  return match[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Split on commas that are not nested inside <>, (), [] or {}.
 * @param {string} text
 */
function splitTopLevel(text) {
  /** @type {string[]} */
  const parts = []
  let depth = 0
  let current = ""
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "<" || ch === "(" || ch === "[" || ch === "{") depth++
    else if (ch === ">" && text[i - 1] !== "-") depth--
    else if (ch === ")" || ch === "]" || ch === "}") depth--
    if (ch === "," && depth === 0) {
      parts.push(current)
      current = ""
    } else {
      current += ch
    }
  }
  if (current.trim()) parts.push(current)
  return parts.map((p) => p.trim()).filter(Boolean)
}

/**
 * Index of the parenthesis closing the one at `open`.
 * @param {string} text
 * @param {number} open
 */
function matchingParen(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++
    else if (text[i] === ")") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Index just after the `<...>` generic list starting at `open`, honouring `->` inside bounds.
 * @param {string} text
 * @param {number} open
 */
function skipGenerics(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === "<") depth++
    else if (text[i] === ">" && text[i - 1] !== "-") {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return open
}

/**
 * Parameters of every `#[tauri::command]` function in a Rust source file, keyed by function name.
 * @param {string} source
 * @returns {Map<string, { params: CommandParam[], renameAll: string | null }>}
 */
export function parseCommandSignatures(source) {
  const text = stripRustComments(source)
  /** @type {Map<string, { params: CommandParam[], renameAll: string | null }>} */
  const result = new Map()
  const attr = /#\[tauri::command(?:\(([^)]*)\))?\]/g
  let m
  while ((m = attr.exec(text))) {
    const renameAll = /rename_all\s*=\s*"([^"]+)"/.exec(m[1] ?? "")?.[1] ?? null
    const fnMatch = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*/y
    const fnStart = text.indexOf("fn ", m.index + m[0].length)
    if (fnStart < 0) continue
    fnMatch.lastIndex = fnStart
    const nameMatch = fnMatch.exec(text)
    if (!nameMatch) continue
    let pos = fnMatch.lastIndex
    if (text[pos] === "<") pos = skipGenerics(text, pos)
    const open = text.indexOf("(", pos)
    const close = matchingParen(text, open)
    if (open < 0 || close < 0) continue
    const params = splitTopLevel(text.slice(open + 1, close))
      .map((raw) => {
        const colon = raw.indexOf(":")
        const name = raw.slice(0, colon).replace(/^mut\s+/, "").trim()
        const type = raw.slice(colon + 1).trim()
        return { name, type }
      })
      .filter((p) => p.name && !INJECTED_TYPE.test(p.type))
      .map((p) => ({ name: p.name, optional: /^(?:std::option::)?Option\s*</.test(p.type) }))
    result.set(nameMatch[1], { params, renameAll })
  }
  return result
}

/**
 * Key the frontend must use for a Rust parameter (Tauri's default camelCase mapping).
 * @param {string} name
 * @param {string | null} renameAll
 */
export function argumentKey(name, renameAll) {
  if (renameAll === "snake_case") return name
  return name.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())
}

/**
 * `invoke(...)` calls. `command` is null for a computed name; `keys` is null when the payload cannot be read statically.
 * @param {string} source
 * @param {string} fileName
 * @returns {InvokeCall[]}
 */
export function extractInvokeCalls(source, fileName) {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  /** @type {InvokeCall[]} */
  const calls = []
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "invoke") {
      const [nameArg, payload] = node.arguments
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      const literal = nameArg && (ts.isStringLiteral(nameArg) || ts.isNoSubstitutionTemplateLiteral(nameArg))
      calls.push({ command: literal ? nameArg.text : null, keys: payloadKeys(payload), file: fileName, line })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return calls
}

/**
 * @param {ts.Expression | undefined} payload
 * @returns {string[] | null}
 */
function payloadKeys(payload) {
  if (!payload) return []
  if (!ts.isObjectLiteralExpression(payload)) return null
  /** @type {string[]} */
  const keys = []
  for (const prop of payload.properties) {
    if (ts.isShorthandPropertyAssignment(prop)) keys.push(prop.name.text)
    else if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) keys.push(prop.name.text)
    else return null
  }
  return keys
}

/**
 * @param {Command[]} commands
 * @param {InvokeCall[]} calls
 * @param {Map<string, string | null>} [renameAllByCommand]
 * @returns {{ findings: Finding[], unchecked: InvokeCall[], unused: string[] }}
 */
export function checkContract(commands, calls, renameAllByCommand = new Map()) {
  const byName = new Map(commands.map((c) => [c.name, c]))
  /** @type {Finding[]} */
  const findings = []
  /** @type {InvokeCall[]} */
  const unchecked = []
  const used = new Set()
  for (const call of calls) {
    if (call.command === null) {
      unchecked.push(call)
      continue
    }
    used.add(call.command)
    const command = byName.get(call.command)
    if (!command) {
      findings.push({ tool: TOOL, rule: "unknown-command", path: call.file, line: call.line, severity: "error", message: `invoke("${call.command}") has no registered Tauri command` })
      continue
    }
    if (call.keys === null || command.params === null) {
      unchecked.push(call)
      continue
    }
    const renameAll = renameAllByCommand.get(command.name) ?? null
    const expected = new Map(command.params.map((p) => [argumentKey(p.name, renameAll), p]))
    for (const key of call.keys) {
      if (!expected.has(key)) {
        findings.push({ tool: TOOL, rule: "unknown-argument", path: call.file, line: call.line, severity: "error", message: `invoke("${call.command}") passes "${key}", which ${command.path} does not accept` })
      }
    }
    for (const [key, param] of expected) {
      if (!param.optional && !call.keys.includes(key)) {
        findings.push({ tool: TOOL, rule: "missing-argument", path: call.file, line: call.line, severity: "error", message: `invoke("${call.command}") omits required "${key}" of ${command.path}` })
      }
    }
  }
  const unused = commands.map((c) => c.name).filter((name) => !used.has(name))
  return { findings, unchecked, unused }
}

/**
 * Rust file that should define a registry path such as `commands::fs::read_file`.
 * @param {string} registryPath
 * @returns {string[]} candidate paths relative to the crate's src directory
 */
export function candidateFiles(registryPath) {
  const segments = registryPath.split("::")
  segments.pop()
  if (segments[0] === "crate") segments.shift()
  if (segments.length === 0) return ["lib.rs"]
  const base = segments.join("/")
  return [`${base}.rs`, `${base}/mod.rs`]
}
