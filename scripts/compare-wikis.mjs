// Compares two LLM Wiki projects by numbers only (never page text), so the report can be shared.
// Usage: node scripts/compare-wikis.mjs <projectA> <projectB> [--json]
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"

const [dirA, dirB] = process.argv.slice(2).filter((a) => !a.startsWith("--"))
const asJson = process.argv.includes("--json")
if (!dirA || !dirB) {
  console.error("Usage: node scripts/compare-wikis.mjs <projectA> <projectB> [--json]")
  process.exit(2)
}

function walk(root) {
  const out = []
  if (!existsSync(root)) return out
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else out.push(path.relative(root, full).replace(/\\/g, "/"))
    }
  }
  visit(root)
  return out
}

const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
const topFolder = (rel) => (rel.includes("/") ? rel.split("/")[0] : "(root)")
const LINK = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g
const MARKER = /<!--\s*([A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*?):start\s*-->/g

function sources(project) {
  const root = path.join(project, "raw", "sources")
  return new Map(walk(root).map((rel) => [rel, hash(path.join(root, rel))]))
}

function wikiStats(project) {
  const root = path.join(project, "wiki")
  const pages = walk(root).filter((rel) => rel.endsWith(".md"))
  const byFolder = {}
  const stems = new Map()
  const inbound = new Map()
  const markers = {}
  let links = 0
  let brokenLinks = 0
  const contents = new Map()
  for (const rel of pages) {
    const text = readFileSync(path.join(root, rel), "utf8")
    contents.set(rel, text)
    stems.set(path.basename(rel, ".md").toLowerCase(), rel)
    stems.set(rel.replace(/\.md$/, "").toLowerCase(), rel)
    const folder = topFolder(rel)
    byFolder[folder] ??= { pages: 0, bytes: 0 }
    byFolder[folder].pages++
    byFolder[folder].bytes += Buffer.byteLength(text)
    for (const m of text.matchAll(MARKER)) markers[m[1]] = (markers[m[1]] ?? 0) + 1
  }
  for (const [rel, text] of contents) {
    for (const m of text.matchAll(LINK)) {
      links++
      const target = m[1].trim().replace(/\.md$/, "").replace(/^wiki\//, "").toLowerCase()
      const hit = stems.get(target) ?? stems.get(path.basename(target))
      if (!hit) brokenLinks++
      else if (hit !== rel) inbound.set(hit, (inbound.get(hit) ?? 0) + 1)
    }
  }
  const structural = new Set(["index.md", "log.md", "overview.md"])
  const orphans = pages.filter((rel) => !structural.has(rel) && !inbound.has(rel)).length
  return { pages, byFolder, links, brokenLinks, orphans, markers, sizes: new Map([...contents].map(([r, t]) => [r, Buffer.byteLength(t)])) }
}

function ingestTiming(project) {
  const file = path.join(project, ".llm-wiki", "runs.json")
  if (!existsSync(file)) return null
  let runs
  try {
    runs = JSON.parse(readFileSync(file, "utf8"))
  } catch (err) {
    return { error: `runs.json is not valid JSON: ${err.message}` }
  }
  const byActivity = {}
  for (const run of Array.isArray(runs) ? runs : []) {
    const key = `${run.activity}:${run.state}`
    byActivity[key] ??= { runs: 0, ms: 0 }
    byActivity[key].runs++
    if (typeof run.startedAt === "number" && typeof run.endedAt === "number") byActivity[key].ms += run.endedAt - run.startedAt
  }
  return byActivity
}

const srcA = sources(dirA)
const srcB = sources(dirB)
let same = 0
let differ = 0
for (const [rel, h] of srcA) if (srcB.has(rel)) (srcB.get(rel) === h ? same++ : differ++)
const onlyA = [...srcA.keys()].filter((r) => !srcB.has(r))
const onlyB = [...srcB.keys()].filter((r) => !srcA.has(r))

const meta = (name) => {
  const a = path.join(dirA, name)
  const b = path.join(dirB, name)
  if (!existsSync(a) || !existsSync(b)) return "missing on one side"
  return hash(a) === hash(b) ? "identical" : `differ (${statSync(a).size} vs ${statSync(b).size} bytes)`
}

const wA = wikiStats(dirA)
const wB = wikiStats(dirB)
const setA = new Set(wA.pages)
const setB = new Set(wB.pages)
const shared = wA.pages.filter((p) => setB.has(p))
const folders = [...new Set([...Object.keys(wA.byFolder), ...Object.keys(wB.byFolder)])].sort()

const report = {
  sources: { a: srcA.size, b: srcB.size, identical: same, differentContent: differ, onlyA: onlyA.length, onlyB: onlyB.length },
  purpose: meta("purpose.md"),
  schema: meta("schema.md"),
  wiki: {
    pages: { a: wA.pages.length, b: wB.pages.length, shared: shared.length },
    largerInB: shared.filter((p) => wB.sizes.get(p) > wA.sizes.get(p)).length,
    smallerInB: shared.filter((p) => wB.sizes.get(p) < wA.sizes.get(p)).length,
    linksPerPage: { a: +(wA.links / wA.pages.length).toFixed(1), b: +(wB.links / wB.pages.length).toFixed(1) },
    brokenLinks: { a: wA.brokenLinks, b: wB.brokenLinks },
    pagesWithoutIncomingLinks: { a: wA.orphans, b: wB.orphans },
    folders: Object.fromEntries(
      folders.map((f) => {
        const a = wA.byFolder[f] ?? { pages: 0, bytes: 0 }
        const b = wB.byFolder[f] ?? { pages: 0, bytes: 0 }
        const inFolder = (p) => topFolder(p) === f
        return [f, {
          a: a.pages,
          b: b.pages,
          onlyA: wA.pages.filter((p) => inFolder(p) && !setB.has(p)).length,
          onlyB: wB.pages.filter((p) => inFolder(p) && !setA.has(p)).length,
          avgKbA: a.pages ? +(a.bytes / a.pages / 1024).toFixed(1) : 0,
          avgKbB: b.pages ? +(b.bytes / b.pages / 1024).toFixed(1) : 0,
        }]
      }),
    ),
    markers: { a: wA.markers, b: wB.markers },
  },
  runs: { a: ingestTiming(dirA), b: ingestTiming(dirB) },
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2))
} else {
  const r = report
  console.log(`Sources: A ${r.sources.a}, B ${r.sources.b}; identical ${r.sources.identical}, different ${r.sources.differentContent}, only A ${r.sources.onlyA}, only B ${r.sources.onlyB}`)
  console.log(`purpose.md: ${r.purpose}; schema.md: ${r.schema}`)
  console.log(`Wiki pages: A ${r.wiki.pages.a}, B ${r.wiki.pages.b}, same path in both ${r.wiki.pages.shared} (larger in B ${r.wiki.largerInB}, smaller ${r.wiki.smallerInB})`)
  console.log(`Links per page: A ${r.wiki.linksPerPage.a}, B ${r.wiki.linksPerPage.b}; broken links: A ${r.wiki.brokenLinks.a}, B ${r.wiki.brokenLinks.b}; pages nobody links to: A ${r.wiki.pagesWithoutIncomingLinks.a}, B ${r.wiki.pagesWithoutIncomingLinks.b}`)
  console.log("\nfolder                 A     B  onlyA onlyB  avgKB A  avgKB B")
  for (const [f, s] of Object.entries(r.wiki.folders)) {
    console.log(`${f.padEnd(20)} ${String(s.a).padStart(4)} ${String(s.b).padStart(5)} ${String(s.onlyA).padStart(6)} ${String(s.onlyB).padStart(5)} ${String(s.avgKbA).padStart(8)} ${String(s.avgKbB).padStart(8)}`)
  }
  console.log("\nMarked sections A:", JSON.stringify(r.wiki.markers.a))
  console.log("Marked sections B:", JSON.stringify(r.wiki.markers.b))
  for (const side of ["a", "b"]) {
    const runs = r.runs[side]
    if (!runs) continue
    console.log(`\nRuns ${side.toUpperCase()}:`)
    for (const [k, v] of Object.entries(runs)) console.log(`  ${k.padEnd(32)} ${String(v.runs).padStart(5)} runs  ${(v.ms / 3_600_000).toFixed(1)} h`)
  }
}
