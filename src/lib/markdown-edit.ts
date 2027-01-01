/**
 * Text changes behind the buttons of the Markdown prompt editor: wrap the selection (bold, code, link), add or
 * remove a prefix on every selected line (heading, list, quote) and insert text at the cursor. Each function takes
 * the text and the selection and returns the new text and selection, so it can be tested without a browser.
 */

export interface TextEdit {
  text: string
  start: number
  end: number
}

/** Puts `before` and `after` around the selection, or around `placeholder` when nothing is selected, and selects the inner text. */
export function wrapSelection(
  text: string,
  start: number,
  end: number,
  before: string,
  after: string,
  placeholder: string,
): TextEdit {
  const inner = text.slice(start, end) || placeholder
  const innerStart = start + before.length
  return {
    text: text.slice(0, start) + before + inner + after + text.slice(end),
    start: innerStart,
    end: innerStart + inner.length,
  }
}

const BLOCK_PREFIX = /^(#{1,6} |[-*+] |\d+\. |> )/

/**
 * Adds a prefix to every line the selection touches, replacing another heading, list or quote prefix. When all
 * lines already have this prefix, it is removed instead. `prefix` may depend on the line's position (numbered lists).
 */
export function toggleLinePrefix(
  text: string,
  start: number,
  end: number,
  prefix: string | ((index: number) => string),
): TextEdit {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1
  const nextBreak = text.indexOf("\n", end > start && text[end - 1] === "\n" ? end - 1 : end)
  const lineEnd = nextBreak < 0 ? text.length : nextBreak
  const lines = text.slice(lineStart, lineEnd).split("\n")
  const prefixFor = (index: number) => (typeof prefix === "string" ? prefix : prefix(index))
  // Numbered prefixes differ per line, so "already has it" means any numbered prefix.
  const hasPrefix = (line: string) => (typeof prefix === "string" ? line.startsWith(prefix) : /^\d+\. /.test(line))
  const remove = lines.every(hasPrefix)
  const changed = lines.map((line, index) =>
    remove ? line.replace(BLOCK_PREFIX, "") : prefixFor(index) + line.replace(BLOCK_PREFIX, ""),
  )
  const block = changed.join("\n")
  return {
    text: text.slice(0, lineStart) + block + text.slice(lineEnd),
    start: lineStart,
    end: lineStart + block.length,
  }
}

/** Replaces the selection with `insert` and puts the cursor after it. */
export function insertText(text: string, start: number, end: number, insert: string): TextEdit {
  const cursor = start + insert.length
  return { text: text.slice(0, start) + insert + text.slice(end), start: cursor, end: cursor }
}
