import { describe, expect, it } from "vitest"
import { findMissingRustDocs, findMissingTsDocs } from "./doc-comments.mjs"
import { flatten, possiblyUnused, stillEnglish } from "./i18n-usage.mjs"
import { checkProse, findInJsonStrings, findInMarkdown } from "./plain-language.mjs"
import { findHardcodedUiText } from "./ui-text.mjs"

const rules = (findings: { rule: string; line: number }[]) => findings.map((f) => `${f.rule}@${f.line}`)

describe("findMissingTsDocs", () => {
  it("reports a file without a header and functions without a comment", () => {
    const src = ["import x from 'y'", "export function a() {}", "export const b = () => 1", "function c() {}"].join("\n")
    expect(rules(findMissingTsDocs(src, "src/a.ts"))).toEqual([
      "missing-file-description@1",
      "missing-function-description@2",
      "missing-function-description@3",
      "missing-function-description@4",
    ])
  })

  it("accepts described files and functions, and ignores tool directives as headers", () => {
    const src = ["// Saves pages.", "/** Writes one page. */", "export function a() {}", "// Reads one page.", "export const b = () => 1", "export const c = 3"].join("\n")
    expect(findMissingTsDocs(src, "src/a.ts")).toEqual([])
    expect(rules(findMissingTsDocs("// @ts-nocheck\nexport const c = 3", "src/b.ts"))).toEqual(["missing-file-description@1"])
  })

  it("takes the comment of the first overload", () => {
    const src = ["// Header.", "/** Parses. */", "export function p(a: string): string", "export function p(a: number): number", "export function p(a: unknown) { return a }"].join("\n")
    expect(findMissingTsDocs(src, "src/a.ts")).toEqual([])
  })
})

describe("findMissingRustDocs", () => {
  it("reports pub functions and commands without a comment, past attributes", () => {
    const src = ["//! Search.", "", "pub fn a() {}", "", "#[tauri::command]", "async fn b() {}", "", "fn private() {}"].join("\n")
    expect(rules(findMissingRustDocs(src, "src-tauri/src/a.rs"))).toEqual(["missing-function-description@3", "missing-function-description@6"])
  })

  it("accepts comments above attributes, and skips the test module", () => {
    const src = ["#![allow(dead_code)]", "// Search.", "/// Finds pages.", "#[tauri::command]", "pub async fn a() {}", "#[cfg(test)]", "mod tests {", "    pub fn helper() {}", "}"].join("\n")
    expect(findMissingRustDocs(src, "src-tauri/src/a.rs")).toEqual([])
  })

  it("reports a file that starts with code", () => {
    expect(rules(findMissingRustDocs("use std::fs;\n", "src-tauri/src/a.rs"))).toEqual(["missing-file-description@1"])
  })
})

describe("findHardcodedUiText", () => {
  it("reports words in JSX text and in text attributes", () => {
    const src = 'export const A = () => <div title="Open the file">Loading panel...<input placeholder="Type a name" /></div>'
    expect(findHardcodedUiText(src, "src/a.tsx").map((f) => f.message.split(" is not")[0])).toEqual([
      'title="Open the file"',
      'text "Loading panel..."',
      'placeholder="Type a name"',
    ])
  })

  it("leaves translated text, symbols and technical tokens alone", () => {
    const src = 'export const A = () => <div title={t("a.b")}>{t("a.c")} · x <input placeholder="http://127.0.0.1:8000" /> HTML <code>raw/sources</code></div>'
    expect(findHardcodedUiText(src, "src/a.tsx")).toEqual([])
  })
})

describe("plain language", () => {
  it("finds filler words, arrows and long dashes as whole words", () => {
    expect(checkProse("We leverage a robust parser → done — really", "a.md", 1).map((f) => f.rule)).toEqual(["ai-wording", "ai-wording", "arrow-for-words", "em-dash"])
    expect(checkProse("The leverages-free robustness test", "a.md", 1)).toEqual([])
  })

  it("skips code, link targets and quoted mentions in Markdown", () => {
    const md = ["Avoid words like \"leverage\".", "```", "leverage → x", "```", "Run `robust` and see [docs](./seamless.md)."].join("\n")
    expect(findInMarkdown(md, "a.md")).toEqual([])
  })

  it("checks only the chosen keys in JSON", () => {
    const json = ['{', '  "id": "robust-importer",', '  "description": "A seamless import"', '}'].join("\n")
    expect(rules(findInJsonStrings(json, "plugin.json", new Set(["description"])))).toEqual(["ai-wording@3"])
  })
})

describe("i18n usage", () => {
  it("flattens bundles and finds unused keys, honouring plural endings and dynamic parents", () => {
    const keys = flatten({ a: { used: "x", gone: "y", count_other: "z" }, labels: { page: "p" } }).map(([k]) => k)
    const source = 't("a.used"); t("a.count", { count }); t(`labels.${type}`)'
    expect(possiblyUnused(keys, source)).toEqual(["a.gone"])
  })

  it("lists translations of four words or more that equal the English text", () => {
    const en: [string, string][] = [["a", "Open the file now"], ["b", "OK"], ["c", "Close the file now"]]
    expect(stillEnglish(en, new Map([["a", "Open the file now"], ["b", "OK"], ["c", "Fermer"]]))).toEqual(["a"])
  })
})
