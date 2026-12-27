import { execFile } from "node:child_process"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { promisify } from "node:util"
import {
  definePlugin,
  slugify,
  startPluginWorker,
  type PluginRunContext,
  type PluginSourceRecord,
} from "@/plugin-sdk"

const execFileAsync = promisify(execFile)

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

async function isGitRepo(dir: string): Promise<boolean> {
  const gitStat = await fs.stat(path.join(dir, ".git")).catch(() => null)
  return Boolean(gitStat)
}

async function discoverRepos(root: string): Promise<string[]> {
  if (await isGitRepo(root)) return [root]
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
  const out: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue
    const sub = path.join(root, entry.name)
    if (await isGitRepo(sub)) out.push(sub)
  }
  return out.sort()
}

async function runGit(repoDir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repoDir, ...args], {
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  })
  return stdout
}

async function syncGitRepos(ctx: PluginRunContext) {
  const reposRoot = typeof ctx.config.reposRoot === "string" ? ctx.config.reposRoot.trim() : ""
  if (!reposRoot) {
    throw new Error("Choose a Repositories folder in Settings -> Activity -> Git Repositories Connector first.")
  }

  const lookbackDays = typeof ctx.config.lookbackDays === "number"
    ? Math.max(1, Math.min(3650, Math.floor(ctx.config.lookbackDays)))
    : 90
  const authorFilter = typeof ctx.config.authorFilter === "string" ? ctx.config.authorFilter.trim() : ""
  const dataClass =
    ctx.config.dataClass === "public" || ctx.config.dataClass === "restricted"
      ? ctx.config.dataClass
      : "internal"

  const repos = await discoverRepos(reposRoot)
  if (ctx.dryRun) {
    return {
      summary: `Preview: discovered ${repos.length} Git repositor${repos.length === 1 ? "y" : "ies"}`,
      stats: { repositories: repos.length },
    }
  }

  const sinceIso = new Date(Date.now() - lookbackDays * 86_400_000).toISOString().slice(0, 10)
  const records: PluginSourceRecord[] = []

  for (let i = 0; i < repos.length; i += 1) {
    if (ctx.signal.aborted) return
    const repoDir = repos[i]
    const repoName = path.basename(repoDir)
    ctx.progress({
      message: `Scanning ${i + 1} of ${repos.length}: ${repoName}`,
      completed: i + 1,
      total: repos.length,
    })

    const logArgs = [
      "log",
      `--since=${sinceIso}`,
      "--date=short",
      "--pretty=format:%ad|%an|%s",
      "-n",
      "120",
    ]
    if (authorFilter) logArgs.push(`--author=${authorFilter}`)
    const rawLog = await runGit(repoDir, logArgs).catch(() => "")
    const commitLines = rawLog.split(/\r?\n/).filter((l) => l.trim() !== "")
    if (commitLines.length === 0 && authorFilter) continue

    const trackedRaw = await runGit(repoDir, ["ls-files"]).catch(() => "")
    const extCounts = new Map<string, number>()
    for (const file of trackedRaw.split(/\r?\n/).filter(Boolean)) {
      const ext = path.extname(file).toLowerCase() || "(no ext)"
      extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1)
    }
    const topExts = Array.from(extCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)

    const readme = await fs.readFile(path.join(repoDir, "README.md"), "utf8").catch(() => "")
    const readmeExcerpt = readme.trim().slice(0, 2_000)

    const contributors = new Set<string>()
    let latestDate = sinceIso
    const formattedCommits: string[] = []
    for (const line of commitLines) {
      const [datePart, authorPart, ...subjParts] = line.split("|")
      if (datePart && datePart > latestDate) latestDate = datePart
      if (authorPart) contributors.add(authorPart.trim())
      formattedCommits.push(`- ${datePart} (${authorPart}): ${subjParts.join("|").trim()}`)
    }

    const slug = slugify(repoName)
    const people = Array.from(contributors).sort()
    const md = [
      "---",
      "type: code",
      "connector: code",
      `title: "Code: ${repoName.replace(/"/g, '\\"')}"`,
      `date: ${latestDate}`,
      `data_class: ${dataClass}`,
      ...(people.length > 0 ? [`people: [${people.map((p) => `"${p.replace(/"/g, '\\"')}"`).join(", ")}]`] : []),
      "tags: [code, repository]",
      "---",
      "",
      `# ${repoName}`,
      "",
      `- Commits since ${sinceIso}: ${commitLines.length}`,
      ...(people.length > 0 ? [`- Contributors: ${people.join(", ")}`] : []),
      ...(topExts.length > 0 ? [`- File types: ${topExts.map(([e, n]) => `${e} (${n})`).join(", ")}`] : []),
      "",
      ...(readmeExcerpt ? ["## README excerpt", "", readmeExcerpt, ""] : []),
      ...(formattedCommits.length > 0 ? ["## Recent commits", "", ...formattedCommits, ""] : []),
    ].join("\n")

    records.push({
      id: `git-repo:${slug}`,
      title: `Code: ${repoName}`,
      date: latestDate,
      relativePath: `code/code-${slug}.md`,
      dataClass,
      tags: ["code"],
      people,
      content: `${md.trimEnd()}\n`,
    })
  }

  let accepted = 0
  let unchanged = 0
  if (records.length > 0) {
    const submitRes = await ctx.sources.submit({
      records,
      checkpoint: `repos:${records.length}`,
      listingMode: "full",
      completeListing: true,
    })
    const receipts = isRecord(submitRes) && Array.isArray(submitRes.receipts) ? submitRes.receipts : []
    accepted = receipts.filter((r) => isRecord(r) && (r.status === "accepted" || r.status === "waiting-for-project")).length
    unchanged = receipts.filter((r) => isRecord(r) && r.status === "unchanged").length
  }

  await ctx.state.write({
    repositoriesScanned: repos.length,
    syncedAt: new Date().toISOString(),
  })

  return {
    summary: `Scanned ${repos.length} repositor${repos.length === 1 ? "y" : "ies"}: ${accepted} new/updated source(s), ${unchanged} unchanged`,
    stats: {
      repositories: repos.length,
      sourcesAccepted: accepted,
      sourcesUnchanged: unchanged,
    },
  }
}

startPluginWorker(
  definePlugin({
    healthCheck: () => ({ healthy: true }),
    commands: {
      run: syncGitRepos,
      preview: syncGitRepos,
    },
  }),
)
