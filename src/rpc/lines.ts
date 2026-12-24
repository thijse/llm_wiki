/** 64 MB: base64 of large source files travels over the link. */
export const DEFAULT_MAX_LINE_LENGTH = 64 * 1024 * 1024

export interface LineSplitterOptions {
  maxLength?: number
  /** Called instead of `onLine` for a line longer than `maxLength`; the rest of that line is dropped. */
  onOversize?: (length: number) => void
}

/** Turns a stream of text chunks into complete lines (`\n` or `\r\n`). */
export function createLineSplitter(onLine: (line: string) => void, options: LineSplitterOptions = {}): (chunk: string) => void {
  const maxLength = options.maxLength ?? DEFAULT_MAX_LINE_LENGTH
  let buffer = ""
  let skipping = false
  let skippedLength = 0
  return (chunk) => {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start)
      const end = newline === -1 ? chunk.length : newline
      const piece = chunk.slice(start, end)
      if (skipping) {
        skippedLength += piece.length
      } else if (buffer.length + piece.length > maxLength) {
        skipping = true
        skippedLength = buffer.length + piece.length
        buffer = ""
      } else {
        buffer += piece
      }
      if (newline === -1) break
      if (skipping) {
        options.onOversize?.(skippedLength)
        skipping = false
        skippedLength = 0
      } else {
        onLine(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer)
        buffer = ""
      }
      start = newline + 1
    }
  }
}
