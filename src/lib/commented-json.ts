/**
 * Comment-tolerant and comment-preserving JSON (JSONC) reader and writer.
 *
 * Allows `.json` configuration and rule files used by LLM Wiki activities and
 * plugins (for example `.llm-wiki/people-rules.json`) to carry a human-readable
 * explanatory `//` comment header, per-property comments, per-rule comments,
 * and trailing commas without losing those comments when updated in code.
 */

export interface ExtractedJsonComments {
  /** Leading `//` or `/* ... *\/` comment block before the root JSON value. */
  header: string
  /** Standalone comments appearing immediately above top-level object keys. */
  propertyComments: Record<string, string>
  /** Standalone comments appearing immediately above array item objects keyed by string `"id"`. */
  itemCommentsById: Record<string, string>
  /** Trailing comments appearing after the root JSON value. */
  footer: string
}

export interface CommentedJsonFormatOptions {
  /** Default explanatory header written when `existingText` has no leading comment header. */
  defaultHeader?: string | readonly string[]
  /** Previous file contents on disk whose comments should be preserved. */
  existingText?: string | null
  /** Default standalone comments for top-level object keys when not already present in `existingText`. */
  propertyComments?: Record<string, string | readonly string[]>
}

/** Removes the invisible byte-order mark that some editors put at the start of a file. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Replaces `//` and `/* ... *\/` comments and trailing commas outside string literals
 * with spaces while keeping `\r` and `\n` in place so line and column numbers in
 * `JSON.parse` error messages match the original file.
 */
export function stripJsonComments(rawText: string): string {
  const input = stripBom(rawText)
  const len = input.length
  const out: string[] = new Array<string>(len)
  let inString = false
  let i = 0

  while (i < len) {
    const ch = input[i]
    if (inString) {
      out[i] = ch
      if (ch === "\\" && i + 1 < len) {
        out[i + 1] = input[i + 1]
        i += 2
        continue
      }
      if (ch === '"') {
        inString = false
      }
      i += 1
      continue
    }

    if (ch === '"') {
      inString = true
      out[i] = ch
      i += 1
      continue
    }

    if (ch === "/" && i + 1 < len && input[i + 1] === "/") {
      out[i] = " "
      out[i + 1] = " "
      i += 2
      while (i < len && input[i] !== "\n") {
        out[i] = input[i] === "\r" ? "\r" : " "
        i += 1
      }
      continue
    }

    if (ch === "/" && i + 1 < len && input[i + 1] === "*") {
      out[i] = " "
      out[i + 1] = " "
      i += 2
      while (i < len) {
        if (input[i] === "*" && i + 1 < len && input[i + 1] === "/") {
          out[i] = " "
          out[i + 1] = " "
          i += 2
          break
        }
        const c = input[i]
        out[i] = c === "\n" || c === "\r" ? c : " "
        i += 1
      }
      continue
    }

    out[i] = ch
    i += 1
  }

  // Second pass: blank out trailing commas before `}` or `]` outside strings.
  inString = false
  i = 0
  while (i < len) {
    const ch = out[i]
    if (inString) {
      if (ch === "\\" && i + 1 < len) {
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      i += 1
      continue
    }
    if (ch === ",") {
      let j = i + 1
      while (j < len) {
        const next = out[j]
        if (next === " " || next === "\t" || next === "\r" || next === "\n") {
          j += 1
        } else {
          break
        }
      }
      if (j < len && (out[j] === "}" || out[j] === "]")) {
        out[i] = " "
      }
    }
    i += 1
  }

  return out.join("")
}

/**
 * Parses a JSON string that may contain `//` comments, `/* ... *\/` comments,
 * UTF-8 BOM, and trailing commas.
 */
export function parseCommentedJson<T = unknown>(rawText: string): T {
  return JSON.parse(stripJsonComments(rawText)) as T
}

/**
 * Formats plain lines or already-prefixed comment lines into a clean `//` block.
 */
export function formatCommentBlock(linesOrText?: string | readonly string[] | null): string {
  if (!linesOrText) return ""
  const rawLines = typeof linesOrText === "string"
    ? linesOrText.replace(/\r\n/g, "\n").split("\n")
    : [...linesOrText].flatMap((line) => line.replace(/\r\n/g, "\n").split("\n"))

  while (rawLines.length > 0 && rawLines[0].trim() === "") rawLines.shift()
  while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === "") rawLines.pop()
  if (rawLines.length === 0) return ""

  return rawLines
    .map((line) => {
      const trimmedEnd = line.replace(/\s+$/, "")
      const trimmed = trimmedEnd.trimStart()
      if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
        return trimmedEnd
      }
      return trimmed === "" ? "//" : `// ${trimmed}`
    })
    .join("\n")
}

/** Joins comment lines after removing trailing spaces and the indent that all non-empty lines share. */
function dedentCommentBlock(lines: readonly string[]): string {
  const cleaned = lines.map((l) => l.replace(/\s+$/, ""))
  let minIndent = Number.POSITIVE_INFINITY
  for (const line of cleaned) {
    if (line.trim() === "") continue
    const match = /^[ \t]*/.exec(line)
    const count = match ? match[0].length : 0
    if (count < minIndent) minIndent = count
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) {
    return cleaned.join("\n")
  }
  return cleaned
    .map((line) => (line.trim() === "" ? "" : line.slice(Math.min(minIndent, line.length))))
    .join("\n")
}

/** Tells whether only spaces or tabs come before this position on its line, so a comment there stands on its own line. */
function isStandaloneAt(text: string, pos: number): boolean {
  let k = pos - 1
  while (k >= 0 && (text[k] === " " || text[k] === "\t")) {
    k -= 1
  }
  return k < 0 || text[k] === "\n"
}

/** Decodes a quoted JSON string, including its escape codes. Throws if the text is not valid JSON. */
function parseStringLiteral(rawLiteral: string): string {
  const parsed: unknown = JSON.parse(rawLiteral)
  return typeof parsed === "string" ? parsed : rawLiteral.slice(1, -1)
}

/** Reads the JSON string that starts at the given quote and returns its value and the position after the closing quote. Bad escapes fall back to the raw text. */
function readJsonStringToken(text: string, startQuoteIdx: number): { value: string; endIdx: number } {
  let i = startQuoteIdx + 1
  const len = text.length
  while (i < len) {
    const ch = text[i]
    if (ch === "\\") {
      i += 2
      continue
    }
    if (ch === '"') {
      const rawLiteral = text.slice(startQuoteIdx, i + 1)
      try {
        return { value: parseStringLiteral(rawLiteral), endIdx: i + 1 }
      } catch {
        return { value: rawLiteral.slice(1, -1), endIdx: i + 1 }
      }
    }
    i += 1
  }
  return { value: text.slice(startQuoteIdx + 1), endIdx: len }
}

/**
 * Extracts header, top-level property comments, array item comments (by `"id"`),
 * and footer comments from an existing commented JSON document.
 */
export function extractJsonComments(rawText?: string | null): ExtractedJsonComments {
  const empty: ExtractedJsonComments = {
    header: "",
    propertyComments: {},
    itemCommentsById: {},
    footer: "",
  }
  if (!rawText || !rawText.trim()) return empty

  const text = stripBom(rawText).replace(/\r\n/g, "\n")
  const len = text.length

  interface Frame {
    kind: "{" | "["
    expectingKey?: boolean
    pendingItemComment?: string
    capturedId?: string
  }

  const stack: Frame[] = []
  let seenRoot = false
  let headerLines: string[] = []
  let pendingLines: string[] = []
  let footerLines: string[] = []
  let rootClosed = false
  const propertyComments: Record<string, string> = {}
  const itemCommentsById: Record<string, string> = {}

  let i = 0
  while (i < len) {
    const ch = text[i]
    if (ch === " " || ch === "\t" || ch === "\n") {
      i += 1
      continue
    }

    if (ch === "/" && i + 1 < len && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const standalone = isStandaloneAt(text, i)
      const start = i
      if (text[i + 1] === "/") {
        i += 2
        while (i < len && text[i] !== "\n") i += 1
      } else {
        i += 2
        while (i < len && !(text[i] === "*" && i + 1 < len && text[i + 1] === "/")) {
          i += 1
        }
        if (i < len) i += 2
      }
      let lineStart = start
      while (lineStart > 0 && (text[lineStart - 1] === " " || text[lineStart - 1] === "\t")) {
        lineStart -= 1
      }
      const rawComment = text.slice(standalone ? lineStart : start, i)
      if (!seenRoot) {
        headerLines.push(rawComment)
      } else if (rootClosed) {
        footerLines.push(rawComment)
      } else if (standalone) {
        pendingLines.push(rawComment)
      }
      continue
    }

    if (!seenRoot) {
      seenRoot = true
    }

    if (ch === "{") {
      const parent = stack.length > 0 ? stack[stack.length - 1] : undefined
      const itemComment =
        parent?.kind === "[" && pendingLines.length > 0
          ? dedentCommentBlock(pendingLines)
          : undefined
      pendingLines = []
      stack.push({ kind: "{", expectingKey: true, pendingItemComment: itemComment })
      i += 1
      continue
    }

    if (ch === "[") {
      pendingLines = []
      stack.push({ kind: "[" })
      i += 1
      continue
    }

    if (ch === "}" || ch === "]") {
      pendingLines = []
      const closed = stack.pop()
      if (closed?.kind === "{" && closed.pendingItemComment && closed.capturedId) {
        if (!itemCommentsById[closed.capturedId]) {
          itemCommentsById[closed.capturedId] = closed.pendingItemComment
        }
      }
      if (stack.length === 0 && seenRoot) {
        rootClosed = true
      }
      i += 1
      continue
    }

    if (ch === ",") {
      pendingLines = []
      const top = stack.length > 0 ? stack[stack.length - 1] : undefined
      if (top?.kind === "{") top.expectingKey = true
      i += 1
      continue
    }

    if (ch === ":") {
      pendingLines = []
      i += 1
      continue
    }

    if (ch === '"') {
      const { value: strVal, endIdx } = readJsonStringToken(text, i)
      i = endIdx
      const top = stack.length > 0 ? stack[stack.length - 1] : undefined
      if (top?.kind === "{" && top.expectingKey) {
        top.expectingKey = false
        if (stack.length === 1 && pendingLines.length > 0) {
          propertyComments[strVal] = dedentCommentBlock(pendingLines)
        }
        pendingLines = []

        if (strVal === "id" && top.pendingItemComment && top.capturedId === undefined) {
          // Peek ahead past whitespace/comments and `:` to see if the value is a string literal.
          let k = i
          while (k < len && (text[k] === " " || text[k] === "\t" || text[k] === "\n")) k += 1
          if (k < len && text[k] === ":") {
            k += 1
            while (k < len && (text[k] === " " || text[k] === "\t" || text[k] === "\n")) k += 1
            if (k < len && text[k] === '"') {
              const idToken = readJsonStringToken(text, k)
              if (idToken.value) top.capturedId = idToken.value
            }
          }
        }
        continue
      }
      pendingLines = []
      continue
    }

    // Numbers, booleans, null, or other tokens.
    pendingLines = []
    while (
      i < len &&
      text[i] !== " " &&
      text[i] !== "\t" &&
      text[i] !== "\n" &&
      text[i] !== "," &&
      text[i] !== "}" &&
      text[i] !== "]" &&
      text[i] !== ":"
    ) {
      i += 1
    }
  }

  return {
    header: headerLines.length > 0 ? dedentCommentBlock(headerLines) : "",
    propertyComments,
    itemCommentsById,
    footer: footerLines.length > 0 ? dedentCommentBlock(footerLines) : "",
  }
}

/** Indents each line of a comment block; empty lines become a bare `//` so the block stays one comment. */
function indentMultiline(block: string, indent: string): string[] {
  return block
    .split("\n")
    .map((line) => (line.trim() === "" ? `${indent}//` : `${indent}${line}`))
}

/**
 * Serializes `value` as 2-space indented JSON while preserving existing header,
 * top-level property, array-item `"id"`, and footer comments (or applying
 * `defaultHeader` when no header exists yet).
 */
export function stringifyCommentedJson(
  value: unknown,
  options?: CommentedJsonFormatOptions,
): string {
  const existing = extractJsonComments(options?.existingText)
  const header = existing.header || formatCommentBlock(options?.defaultHeader)

  const mergedPropComments: Record<string, string> = {}
  if (options?.propertyComments) {
    for (const [key, raw] of Object.entries(options.propertyComments)) {
      const formatted = formatCommentBlock(raw)
      if (formatted) mergedPropComments[key] = formatted
    }
  }
  for (const [key, raw] of Object.entries(existing.propertyComments)) {
    if (raw) mergedPropComments[key] = raw
  }

  const rawJson = JSON.stringify(value, null, 2)
  const lines = rawJson.split("\n")
  const outLines: string[] = []

  const hasPropComments = Object.keys(mergedPropComments).length > 0
  const hasItemComments = Object.keys(existing.itemCommentsById).length > 0

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]

    if (hasPropComments) {
      const topPropMatch = /^  ("(?:\\.|[^"\\])*"):\s/.exec(line)
      if (topPropMatch) {
        try {
          const propName = parseStringLiteral(topPropMatch[1])
          const comment = mergedPropComments[propName]
          if (comment) {
            outLines.push(...indentMultiline(comment, "  "))
          }
        } catch {
          // Ignore malformed key match.
        }
      }
    }

    if (hasItemComments) {
      const openObjMatch = /^( {2,})\{$/.exec(line)
      if (openObjMatch) {
        const objIndent = openObjMatch[1]
        const fieldIndent = `${objIndent}  `
        let foundId: string | undefined
        for (let look = idx + 1; look < lines.length; look += 1) {
          const inner = lines[look]
          if (inner === `${objIndent}}` || inner === `${objIndent}},`) break
          if (inner.startsWith(fieldIndent) && !inner.startsWith(`${fieldIndent}  `)) {
            const idMatch = new RegExp(`^${fieldIndent}"id":\\s*("(?:\\\\.|[^"\\\\])*")`).exec(inner)
            if (idMatch) {
              try {
                foundId = parseStringLiteral(idMatch[1])
              } catch {
                foundId = undefined
              }
              break
            }
          }
        }
        if (foundId && existing.itemCommentsById[foundId]) {
          outLines.push(...indentMultiline(existing.itemCommentsById[foundId], objIndent))
        }
      }
    }

    outLines.push(line)
  }

  const parts: string[] = []
  if (header) parts.push(header)
  parts.push(outLines.join("\n"))
  if (existing.footer) parts.push(existing.footer)
  return `${parts.join("\n")}\n`
}

/**
 * Ensures raw user-edited JSONC text is syntactically valid and carries the
 * default explanatory comment header when the text had no header comment yet,
 * while keeping the user's exact formatting and inline comments intact.
 */
export function ensureCommentHeaderOnRawJson(
  rawText: string,
  defaultHeader?: string | readonly string[],
): { parsed: unknown; formattedText: string } {
  const parsed = parseCommentedJson(rawText)
  const normalized = stripBom(rawText).replace(/\r\n/g, "\n").trimEnd()
  const existing = extractJsonComments(normalized)
  const header = formatCommentBlock(defaultHeader)
  if (!existing.header && header) {
    return {
      parsed,
      formattedText: `${header}\n${normalized.trimStart()}\n`,
    }
  }
  return {
    parsed,
    formattedText: `${normalized}\n`,
  }
}
