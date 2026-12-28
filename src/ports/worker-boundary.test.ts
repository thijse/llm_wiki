/**
 * Rule R2 of plans/background-worker-detailed-design.md: the code that runs in the background
 * worker may not depend, at runtime, on the screen (stores, components, React, i18n) or on Tauri.
 * Type-only imports are allowed; they disappear at build time.
 */
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const ROOT = path.resolve(__dirname, "../..")

/** Entry point of the background worker bundle. */
const WORKER_ENTRIES = ["src/worker/main.ts"]

const FORBIDDEN_PACKAGES = [/^react($|\/)/, /^react-dom($|\/)/, /^react-i18next$/, /^i18next$/, /^zustand($|\/)/, /^@tauri-apps\//]
const FORBIDDEN_FOLDERS = ["src/stores/", "src/i18n/", "src/components/", "src/hooks/"]
// The window's way to the worker; loaded in the worker, they would send calls to the worker itself.
const WINDOW_CLIENT =
  /^src\/lib\/(ingest-queue|clip-watcher|dedup-queue|deep-research|review-scorer|librarian|plugin|project-file-sync|scheduled-import|embedding-reindex)-client\.ts$|^src\/lib\/(worker-events|worker-settings|window-runs|lint-run|dedup-scan)\.ts$/
// Pure logic that still lives under src/components; to be moved to src/lib.
const ALLOWED_FILES = new Set(["src/components/settings/llm-presets.ts", "src/components/settings/preset-resolver.ts"])

function resolveLocal(spec: string, fromFile: string): string | null {
  let base: string
  if (spec.startsWith("@/")) base = path.join(ROOT, "src", spec.slice(2))
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(fromFile), spec)
  else return null
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    if (/\.(tsx?|json)$/.test(candidate) && existsSync(candidate)) return candidate
  }
  throw new Error(`Cannot resolve "${spec}" from ${path.relative(ROOT, fromFile)}`)
}

function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name) return false
  const bindings = clause.namedBindings
  return Boolean(bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every((e) => e.isTypeOnly))
}

/** Module specifiers a file loads at runtime (static, re-exports and dynamic imports). */
function runtimeImports(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
  const specs: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !isTypeOnlyImport(node)) {
      specs.push(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly) {
      specs.push(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [arg] = node.arguments
      if (arg && ts.isStringLiteral(arg)) specs.push(arg.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return specs
}

function findViolations(entries: string[]): string[] {
  const parent = new Map<string, string | null>()
  const queue = entries.map((e) => path.join(ROOT, e))
  queue.forEach((e) => parent.set(e, null))
  const violations: string[] = []
  const chain = (file: string): string => {
    const parts: string[] = []
    for (let f: string | null = file; f; f = parent.get(f) ?? null) parts.unshift(path.relative(ROOT, f).replace(/\\/g, "/"))
    return parts.join(" -> ")
  }
  while (queue.length > 0) {
    const file = queue.shift()!
    if (file.endsWith(".json")) continue
    for (const spec of runtimeImports(file)) {
      const resolved = resolveLocal(spec, file)
      if (!resolved) {
        if (FORBIDDEN_PACKAGES.some((re) => re.test(spec))) violations.push(`${chain(file)} imports "${spec}"`)
        continue
      }
      const rel = path.relative(ROOT, resolved).replace(/\\/g, "/")
      const forbidden =
        rel.endsWith(".tsx") || FORBIDDEN_FOLDERS.some((folder) => rel.startsWith(folder)) || WINDOW_CLIENT.test(rel)
      if (forbidden && !ALLOWED_FILES.has(rel)) {
        violations.push(`${chain(file)} -> ${rel}`)
        continue
      }
      if (!parent.has(resolved)) {
        parent.set(resolved, file)
        queue.push(resolved)
      }
    }
  }
  return violations
}

describe("worker boundary", () => {
  it("keeps screen code and Tauri out of the worker's runtime imports", () => {
    expect(findViolations(WORKER_ENTRIES)).toEqual([])
  })

  it("keeps the watched folder ready to run in the worker", () => {
    expect(findViolations(["src/lib/scheduled-import.ts"])).toEqual([])
  })

  it("keeps change detection ready to run in the worker", () => {
    expect(findViolations(["src/lib/project-file-sync.ts"])).toEqual([])
  })

  it("keeps clip pickup ready to run in the worker", () => {
    expect(findViolations(["src/lib/clip-watcher.ts"])).toEqual([])
  })

  it("keeps the review sweep ready to run in the worker", () => {
    expect(findViolations(["src/lib/sweep-reviews.ts"])).toEqual([])
  })

  it("keeps lint ready to run in the worker", () => {
    expect(findViolations(["src/lib/lint-pass.ts"])).toEqual([])
  })

  it("keeps review scoring ready to run in the worker", () => {
    expect(findViolations(["src/lib/review-scorer.ts"])).toEqual([])
  })

  it("keeps link enrichment ready to run in the worker", () => {
    expect(findViolations(["src/lib/enrich-wikilinks.ts"])).toEqual([])
  })

  it("keeps the duplicate merge queue ready to run in the worker", () => {
    expect(findViolations(["src/lib/dedup-queue.ts"])).toEqual([])
  })

  it("keeps deep research ready to run in the worker", () => {
    expect(findViolations(["src/lib/deep-research.ts"])).toEqual([])
  })

  it("keeps the embedding re-index ready to run in the worker", () => {
    expect(findViolations(["src/worker/embedding-service.ts"])).toEqual([])
  })

  it("detects a window client import with the chain that leads to it", () => {
    expect(findViolations(["src/lib/reset-project-state.ts"])).toContain(
      "src/lib/reset-project-state.ts -> src/lib/deep-research-client.ts",
    )
  })

  it("detects a screen import with the chain that leads to it", () => {
    expect(findViolations(["src/ports/screen.ts"])).toContain("src/ports/screen.ts -> src/stores/activity-store.ts")
  })
})
