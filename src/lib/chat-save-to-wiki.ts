/**
 * Helpers for saving an assistant chat answer as a wiki page. They remove
 * hidden markers and model thinking from the answer and pick a page title.
 */

/**
 * Removes the hidden `save-worthy` and `sources` comments and any `<think>` or `<thinking>`
 * blocks (also an unclosed one at the end), then trims the text.
 */
export function cleanAssistantContentForWikiSave(content: string): string {
  return content
    .replace(/<!--\s*(?:save-worthy|sources):[^\n]*?-->/g, "")
    .replace(/<think(?:ing)?>\s*[\s\S]*?<\/think(?:ing)?>\s*/gi, "")
    .replace(/<think(?:ing)?>\s*[\s\S]*$/gi, "")
    .replace(/^\s+/, "")
    .trimEnd()
}

/** Uses the first non-empty line, without heading marks and cut to 60 characters, as the title; falls back to "Saved Query". */
export function titleFromCleanAssistantContent(clean: string): string {
  const firstVisibleLine = clean
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0)
  return firstVisibleLine?.slice(0, 60) || "Saved Query"
}
